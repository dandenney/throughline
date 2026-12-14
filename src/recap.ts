import type { DatabaseSync } from "node:sqlite";
import type { TimeWindow } from "./calendar.ts";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { withWriteTransaction } from "./database.ts";

const HISTORY_PAGE_SIZE = 20;
export const itemTitleLimit = 200;
export const recapLimits = { currentState: 4000, unresolvedLine: 500, unresolvedCount: 12, nextStep: 1000, source: 1000 } as const;
export const itemTitle = z.string().trim().min(1).max(itemTitleLimit);
const itemKind = z.enum(["project", "routine", "possibility"]);
export const memorySource = z.string().trim().min(1).max(recapLimits.source);
export const itemId = z.string().trim().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const overviewItemInput = z.strictObject({
  itemId,
  title: itemTitle,
  kind: itemKind,
  tracked: z.boolean(),
  source: memorySource,
});

export const captureId = z.string().trim().min(1).max(200);
const recapState = z.strictObject({
  currentState: z.string().trim().min(1).max(recapLimits.currentState),
  unresolved: z.array(z.string().trim().min(1).max(recapLimits.unresolvedLine)).max(recapLimits.unresolvedCount),
  nextStep: z.string().trim().min(1).max(recapLimits.nextStep),
});
export const recapInput = recapState.extend({
  itemId,
  captureId,
  newItem: z.strictObject({ title: itemTitle, kind: itemKind }).optional(),
  source: memorySource,
});
export const scopedRecapInput = recapInput.omit({ itemId: true, newItem: true });
export const correctionInput = z.strictObject({
  itemId,
  captureId,
  supersedesCaptureId: captureId,
  changes: recapState.partial().refine(
    ({ currentState, unresolved, nextStep }) => currentState !== undefined || unresolved !== undefined || nextStep !== undefined,
    { message: "Change at least one Recap field." },
  ),
  source: memorySource,
});

export const CORRECTION_ERRORS = {
  "unknown-recap": { status: 404, error: "The Recap to correct was not found." },
  conflict: { status: 409, error: "A different capture already uses this ID." },
  stale: { status: 409, error: "Read the current Recap before correcting it." },
} as const;

type OverviewInput = z.infer<typeof overviewItemInput>;
type RecapInput = z.infer<typeof recapInput>;
type CorrectionInput = z.infer<typeof correctionInput>;
type RecapEntry = Omit<RecapInput, "newItem"> & { harness?: "Codex" };
type OverviewRow = Omit<OverviewInput, "tracked"> & { tracked: number; recordedAt: string };
type RecapRow = Omit<RecapEntry, "unresolved" | "harness"> & { unresolved: string; recordedAt: string; harness: "Codex" | null };

function decodeRecap({ harness, ...row }: RecapRow) {
  return { ...row, unresolved: JSON.parse(row.unresolved) as string[], ...(harness && { harness }) };
}

export function createRecapStore(database: DatabaseSync, now: () => Date) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS overview_item (
      itemId TEXT NOT NULL PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('project', 'routine', 'possibility')),
      tracked INTEGER NOT NULL CHECK (tracked IN (0, 1)),
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS overview_item_change (
      itemId TEXT NOT NULL REFERENCES overview_item (itemId),
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      tracked INTEGER NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS overview_change_by_item ON overview_item_change (itemId);

    INSERT INTO overview_item_change (itemId, title, kind, tracked, source, recordedAt)
    SELECT i.itemId, i.title, i.kind, i.tracked, i.source, i.recordedAt
    FROM overview_item i WHERE i.tracked = 1 AND NOT EXISTS (
      SELECT 1 FROM overview_item_change h WHERE h.itemId = i.itemId
    );

    CREATE TRIGGER IF NOT EXISTS tracked_item_added
    AFTER INSERT ON overview_item WHEN NEW.tracked = 1
    BEGIN
      INSERT INTO overview_item_change (itemId, title, kind, tracked, source, recordedAt)
      VALUES (NEW.itemId, NEW.title, NEW.kind, NEW.tracked, NEW.source, NEW.recordedAt);
    END;

    CREATE TRIGGER IF NOT EXISTS tracked_item_changed
    AFTER UPDATE ON overview_item WHEN OLD.tracked = 1 OR NEW.tracked = 1
    BEGIN
      INSERT INTO overview_item_change (itemId, title, kind, tracked, source, recordedAt)
      VALUES (NEW.itemId, NEW.title, NEW.kind, NEW.tracked, NEW.source, NEW.recordedAt);
    END;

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

    CREATE TABLE IF NOT EXISTS recap_correction (
      itemId TEXT NOT NULL,
      captureId TEXT NOT NULL,
      supersedesCaptureId TEXT NOT NULL,
      PRIMARY KEY (itemId, captureId),
      FOREIGN KEY (itemId, captureId) REFERENCES recap (itemId, captureId),
      FOREIGN KEY (itemId, supersedesCaptureId) REFERENCES recap (itemId, captureId),
      CHECK (captureId <> supersedesCaptureId)
    ) STRICT;
  `);

  if (!database.prepare("PRAGMA table_info(recap)").all().some(({ name }) => name === "harness")) {
    database.exec("ALTER TABLE recap ADD COLUMN harness TEXT CHECK (harness = 'Codex')");
  }

  const setItem = database.prepare(`
    INSERT INTO overview_item (itemId, title, kind, tracked, source, recordedAt)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (itemId) DO UPDATE SET title = excluded.title, kind = excluded.kind,
      tracked = excluded.tracked, source = excluded.source, recordedAt = excluded.recordedAt
    WHERE overview_item.title <> excluded.title OR overview_item.kind <> excluded.kind
      OR overview_item.tracked <> excluded.tracked OR overview_item.source <> excluded.source
    RETURNING *
  `);
  const trackedItems = database.prepare(`
    SELECT * FROM overview_item WHERE tracked = 1 ORDER BY title COLLATE NOCASE, itemId
  `);
  const projects = database.prepare("SELECT * FROM overview_item WHERE kind = 'project' ORDER BY title COLLATE NOCASE, itemId");
  const addProject = database.prepare(`
    INSERT INTO overview_item (itemId, title, kind, tracked, source, recordedAt)
    VALUES (?, ?, 'project', 1, ?, ?) ON CONFLICT (itemId) DO NOTHING
  `);
  const selectProject = database.prepare(`
    UPDATE overview_item SET tracked = ?, source = ?, recordedAt = ?
    WHERE itemId = ? AND kind = 'project' AND tracked <> ?
  `);
  const latest = database.prepare("SELECT * FROM recap WHERE itemId = ? ORDER BY rowid DESC LIMIT 1");
  const findItem = database.prepare("SELECT * FROM overview_item WHERE itemId = ?");
  const seedItem = database.prepare(`
    INSERT INTO overview_item (itemId, title, kind, tracked, source, recordedAt)
    VALUES (?, ?, ?, 0, ?, ?)
    ON CONFLICT (itemId) DO NOTHING
  `);
  const insert = database.prepare(`
    INSERT INTO recap (itemId, captureId, currentState, unresolved, nextStep, source, recordedAt, harness)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (itemId, captureId) DO NOTHING
    RETURNING *
  `);
  const find = database.prepare("SELECT * FROM recap WHERE itemId = ? AND captureId = ?");

  const findCorrection = database.prepare("SELECT supersedesCaptureId FROM recap_correction WHERE itemId = ? AND captureId = ?");
  const insertCorrection = database.prepare("INSERT INTO recap_correction (itemId, captureId, supersedesCaptureId) VALUES (?, ?, ?)");
  const codexUpdates = database.prepare("SELECT * FROM recap WHERE harness = 'Codex' ORDER BY rowid DESC LIMIT 10");
  const changedRecaps = database.prepare("SELECT * FROM recap WHERE recordedAt >= ? AND recordedAt < ?");
  const changedOverview = database.prepare("SELECT * FROM overview_item_change WHERE recordedAt >= ? AND recordedAt < ? ORDER BY rowid DESC");
  const history = database.prepare(`
    SELECT r.captureId, r.source, r.recordedAt, c.supersedesCaptureId
    FROM recap r
    LEFT JOIN recap_correction c ON c.itemId = r.itemId AND c.captureId = r.captureId
    WHERE r.itemId = ? AND (? IS NULL OR r.rowid < (
      SELECT rowid FROM recap WHERE itemId = r.itemId AND captureId = ?
    ))
    ORDER BY r.rowid DESC LIMIT ?
  `);

  function readRecap(row: RecapRow) {
    const lineage = findCorrection.get(row.itemId, row.captureId) as { supersedesCaptureId: string } | undefined;
    return { ...decodeRecap(row), ...lineage };
  }

  function getRecap(id: string, capture?: string) {
    const row = (capture ? find.get(id, capture) : latest.get(id)) as RecapRow | undefined;
    return row ? readRecap(row) : null;
  }

  function persistRecap(entry: RecapEntry) {
    const { itemId, captureId, currentState, unresolved, nextStep, source } = entry;
    const row = insert.get(
      itemId, captureId, currentState, JSON.stringify(unresolved), nextStep, source, now().toISOString(), entry.harness ?? null,
    ) as RecapRow | undefined;
    if (row) return { status: "created" as const, recap: readRecap(row) };

    const { recordedAt, ...saved } = readRecap(find.get(itemId, captureId) as RecapRow);
    if (!isDeepStrictEqual(saved, entry)) return { status: "conflict" as const };
    return { status: "replayed" as const, recap: { ...saved, recordedAt } };
  }

  function isProject(id: string) {
    return (findItem.get(id) as OverviewRow | undefined)?.kind === "project";
  }

  return {
    isProject,
    projects() {
      return (projects.all() as OverviewRow[]).map((row) => ({
        ...row, tracked: Boolean(row.tracked), recap: getRecap(row.itemId),
      }));
    },
    addProject(id: string, alternateId: string, title: string, source: string) {
      return withWriteTransaction(database, () => {
        for (const candidate of new Set([id, alternateId])) {
          if (addProject.run(candidate, title, source, now().toISOString()).changes === 1) return "added";
          const existing = findItem.get(candidate) as OverviewRow;
          if (existing.kind === "project" && existing.title === title) {
            return existing.tracked ? "selected" : "put-away";
          }
        }
        return "conflict";
      });
    },
    selectProject(id: string, tracked: boolean, source: string) {
      selectProject.run(Number(tracked), source, now().toISOString(), id, Number(tracked));
      return (findItem.get(id) as OverviewRow | undefined)?.kind === "project";
    },
    setItem(item: OverviewInput) {
      const { itemId, title, kind, tracked, source } = item;
      const row = (setItem.get(itemId, title, kind, Number(tracked), source, now().toISOString())
        ?? findItem.get(itemId)) as OverviewRow;
      return { ...row, tracked: Boolean(row.tracked) };
    },
    overview() {
      const items = (trackedItems.all() as OverviewRow[]).map((row) => ({
        ...row, tracked: Boolean(row.tracked), recap: getRecap(row.itemId),
      }));
      return { items };
    },
    codexUpdates() {
      return (codexUpdates.all() as RecapRow[]).map(readRecap);
    },
    saveCodexRecap(entry: Omit<RecapEntry, "harness">) {
      if (!isProject(entry.itemId)) {
        return { status: "unknown-item" as const };
      }
      return persistRecap({ ...entry, harness: "Codex" });
    },
    saveRecap({ newItem, ...entry }: RecapInput) {
      if (findItem.get(entry.itemId)) return persistRecap(entry);
      if (!newItem) return { status: "unknown-item" as const };

      return withWriteTransaction(database, () => {
        seedItem.run(entry.itemId, newItem.title, newItem.kind, entry.source, now().toISOString());
        return persistRecap(entry);
      });
    },
    correctRecap(input: CorrectionInput) {
      const { itemId, captureId, supersedesCaptureId, changes, source } = input;
      return withWriteTransaction(database, () => {
        const base = find.get(itemId, supersedesCaptureId) as RecapRow | undefined;
        if (!base) return { status: "unknown-recap" as const };
        const original = decodeRecap(base);
        const entry = {
          itemId, captureId, source,
          currentState: changes.currentState ?? original.currentState,
          unresolved: changes.unresolved ?? original.unresolved,
          nextStep: changes.nextStep ?? original.nextStep,
        };

        const existing = getRecap(itemId, captureId);
        if (existing) {
          const { recordedAt, ...saved } = existing;
          if (!isDeepStrictEqual(saved, { ...entry, supersedesCaptureId })) {
            return { status: "conflict" as const };
          }
          return { status: "replayed" as const, recap: { ...saved, recordedAt } };
        }

        const current = latest.get(itemId) as RecapRow;
        if (current.captureId !== supersedesCaptureId) return { status: "stale" as const };
        const result = persistRecap(entry);
        if (result.status !== "created") throw new Error("Correction capture unexpectedly already exists.");
        insertCorrection.run(itemId, captureId, supersedesCaptureId);
        return { status: "created" as const, recap: { ...result.recap, supersedesCaptureId } };
      });
    },
    getRecap,
    changes({ startInclusive, endExclusive }: TimeWindow) {
      return [
        ...(changedRecaps.all(startInclusive, endExclusive) as RecapRow[]).map((row) => ({
          type: "recap" as const, record: readRecap(row),
        })),
        ...(changedOverview.all(startInclusive, endExclusive) as OverviewRow[]).map((row) => ({
          type: "overview-item" as const, record: { ...row, tracked: Boolean(row.tracked) },
        })),
      ];
    },
    history(id: string, before?: string) {
      if (before !== undefined && !find.get(id, before)) return null;
      const rows = history.all(id, before ?? null, before ?? null, HISTORY_PAGE_SIZE + 1) as {
        captureId: string; source: string; recordedAt: string; supersedesCaptureId: string | null;
      }[];
      return {
        captures: rows.slice(0, HISTORY_PAGE_SIZE),
        nextBeforeCaptureId: rows.length > HISTORY_PAGE_SIZE ? rows[HISTORY_PAGE_SIZE - 1].captureId : null,
      };
    },
  };
}
