import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const itemTitle = z.string().trim().min(1).max(200);
const itemKind = z.enum(["project", "routine", "possibility"]);
const source = z.string().trim().min(1).max(1000);
export const itemId = z.string().trim().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const overviewItemInput = z.strictObject({
  itemId,
  title: itemTitle,
  kind: itemKind,
  tracked: z.boolean(),
  source,
});

export const recapInput = z.strictObject({
  itemId,
  captureId: z.string().trim().min(1).max(200),
  newItem: z.strictObject({ title: itemTitle, kind: itemKind }).optional(),
  currentState: z.string().trim().min(1).max(4000),
  unresolved: z.array(z.string().trim().min(1).max(500)).max(12),
  nextStep: z.string().trim().min(1).max(1000),
  source,
});

type OverviewInput = z.infer<typeof overviewItemInput>;
type RecapInput = z.infer<typeof recapInput>;
type RecapEntry = Omit<RecapInput, "newItem">;
type OverviewRow = Omit<OverviewInput, "tracked"> & { tracked: number; recordedAt: string };
type RecapRow = Omit<RecapEntry, "unresolved"> & { unresolved: string; recordedAt: string };

function readRecap(row: RecapRow) {
  return { ...row, unresolved: JSON.parse(row.unresolved) as string[] };
}

export function createRecapStore(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS overview_item (
      itemId TEXT NOT NULL PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('project', 'routine', 'possibility')),
      tracked INTEGER NOT NULL CHECK (tracked IN (0, 1)),
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS recap (
      itemId TEXT NOT NULL REFERENCES overview_item (itemId),
      captureId TEXT NOT NULL,
      currentState TEXT NOT NULL,
      unresolved TEXT NOT NULL,
      nextStep TEXT NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      PRIMARY KEY (itemId, captureId)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS recap_by_item ON recap (itemId);
  `);

  const setItem = database.prepare(`
    INSERT INTO overview_item (itemId, title, kind, tracked, source, recordedAt)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (itemId) DO UPDATE SET title = excluded.title, kind = excluded.kind,
      tracked = excluded.tracked, source = excluded.source, recordedAt = excluded.recordedAt
    RETURNING *
  `);
  const trackedItems = database.prepare(`
    SELECT * FROM overview_item WHERE tracked = 1 ORDER BY title COLLATE NOCASE, itemId
  `);
  const latest = database.prepare("SELECT * FROM recap WHERE itemId = ? ORDER BY rowid DESC LIMIT 1");
  const itemExists = database.prepare("SELECT 1 FROM overview_item WHERE itemId = ?");
  const seedItem = database.prepare(`
    INSERT INTO overview_item (itemId, title, kind, tracked, source, recordedAt)
    VALUES (?, ?, ?, 0, ?, ?)
    ON CONFLICT (itemId) DO NOTHING
  `);
  const insert = database.prepare(`
    INSERT INTO recap (itemId, captureId, currentState, unresolved, nextStep, source, recordedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (itemId, captureId) DO NOTHING
    RETURNING *
  `);
  const find = database.prepare("SELECT * FROM recap WHERE itemId = ? AND captureId = ?");

  function latestRecap(id: string) {
    const row = latest.get(id) as RecapRow | undefined;
    return row ? readRecap(row) : null;
  }

  function persistRecap(entry: RecapEntry) {
    const { itemId, captureId, currentState, unresolved, nextStep, source } = entry;
    const row = insert.get(
      itemId, captureId, currentState, JSON.stringify(unresolved), nextStep, source, new Date().toISOString(),
    ) as RecapRow | undefined;
    if (row) return { status: "created" as const, recap: readRecap(row) };

    const { recordedAt, ...saved } = readRecap(find.get(itemId, captureId) as RecapRow);
    if (!isDeepStrictEqual(saved, entry)) return { status: "conflict" as const };
    return { status: "replayed" as const, recap: { ...saved, recordedAt } };
  }

  return {
    setItem(item: OverviewInput) {
      const { itemId, title, kind, tracked, source } = item;
      const row = setItem.get(itemId, title, kind, Number(tracked), source, new Date().toISOString()) as OverviewRow;
      return { ...row, tracked: Boolean(row.tracked) };
    },
    overview() {
      const items = (trackedItems.all() as OverviewRow[]).map((row) => ({
        ...row, tracked: Boolean(row.tracked), recap: latestRecap(row.itemId),
      }));
      return { items };
    },
    saveRecap({ newItem, ...entry }: RecapInput) {
      if (itemExists.get(entry.itemId)) return persistRecap(entry);
      if (!newItem) return { status: "unknown-item" as const };

      database.exec("BEGIN IMMEDIATE");
      try {
        seedItem.run(entry.itemId, newItem.title, newItem.kind, entry.source, new Date().toISOString());
        const result = persistRecap(entry);
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    latestRecap,
  };
}
