import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DAY_MS } from "./calendar.ts";
import type { Calendar, TimeWindow } from "./calendar.ts";

export const routineName = z.string().trim().min(1).max(100);

export const newActivity = z.strictObject({
  routine: routineName,
  runId: z.string().trim().min(1).max(200),
  outcome: z.enum(["success", "failure"]),
  materialChange: z.boolean().optional().describe("Set true when this run reports a material change to show separately in Catch-up."),
  summary: z.string().trim().min(1).max(2000),
  source: z.string().trim().min(1).max(1000),
});

type NewActivity = z.infer<typeof newActivity>;
type ActivityRow = Omit<NewActivity, "materialChange"> & { materialChange: number; recordedAt: string };

export function isRoutineSuccess(run: { outcome: string; materialChange?: boolean }) {
  return run.outcome === "success" && !run.materialChange;
}

function readActivity({ materialChange, ...row }: ActivityRow) {
  return { ...row, ...(materialChange ? { materialChange: true as const } : {}) };
}

export function createActivityStore(database: DatabaseSync, now: () => Date, calendar: Calendar) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      routine TEXT NOT NULL,
      runId TEXT NOT NULL,
      outcome TEXT NOT NULL,
      summary TEXT NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      materialChange INTEGER NOT NULL DEFAULT 0 CHECK (materialChange IN (0, 1)),
      PRIMARY KEY (routine, runId)
    ) STRICT;
  `);

  const columns = database.prepare("PRAGMA table_info(activity)").all();
  if (!columns.some(({ name }) => name === "materialChange")) {
    database.exec("ALTER TABLE activity ADD COLUMN materialChange INTEGER NOT NULL DEFAULT 0 CHECK (materialChange IN (0, 1))");
  }
  database.exec("CREATE INDEX IF NOT EXISTS activity_by_routine_and_date ON activity (routine, recordedAt);");

  const insert = database.prepare(`
    INSERT INTO activity (routine, runId, outcome, summary, source, recordedAt, materialChange)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (routine, runId) DO NOTHING
    RETURNING *
  `);
  const find = database.prepare("SELECT * FROM activity WHERE routine = ? AND runId = ?");
  const recent = database.prepare(`
    SELECT * FROM activity WHERE routine = ?
    ORDER BY recordedAt DESC, rowid DESC LIMIT 20
  `);

  const range = database.prepare(`
    SELECT * FROM activity WHERE routine = ? AND recordedAt >= ? AND recordedAt < ?
    ORDER BY recordedAt DESC, rowid DESC
  `);

  return {
    record({ materialChange = false, ...entry }: NewActivity) {
      const { routine, runId, outcome, summary, source } = entry;
      const row = insert.get(routine, runId, outcome, summary, source, now().toISOString(), Number(materialChange)) as ActivityRow | undefined;
      if (row) return { status: "created" as const, activity: readActivity(row) };

      const existing = find.get(routine, runId) as ActivityRow;
      const { recordedAt, ...savedEntry } = readActivity(existing);
      const expected = { ...entry, ...(materialChange ? { materialChange: true } : {}) };
      if (!isDeepStrictEqual(savedEntry, expected)) {
        return { status: "conflict" as const };
      }
      return { status: "replayed" as const, activity: { ...savedEntry, recordedAt } };
    },
    list(routine: string, day?: string) {
      if (!day) return { activity: (recent.all(routine) as ActivityRow[]).map(readActivity) };
      // Search the UTC day plus its neighbors, then apply the configured calendar.
      const center = Date.parse(day);
      return {
        activity: (range.all(
          routine, new Date(center - DAY_MS).toISOString(), new Date(center + 2 * DAY_MS).toISOString(),
        ) as ActivityRow[]).filter((row) => calendar.date(row.recordedAt) === day).map(readActivity),
      };
    },
    between(routine: string, { startInclusive, endExclusive }: TimeWindow) {
      return (range.all(routine, startInclusive, endExclusive) as ActivityRow[]).map(readActivity);
    },
  };
}
