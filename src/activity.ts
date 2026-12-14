import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const routineName = z.string().trim().min(1).max(100);

export const newActivity = z.strictObject({
  routine: routineName,
  runId: z.string().trim().min(1).max(200),
  outcome: z.enum(["success", "failure"]),
  summary: z.string().trim().min(1).max(2000),
  source: z.string().trim().min(1).max(1000),
});

type NewActivity = z.infer<typeof newActivity>;
type Activity = NewActivity & { recordedAt: string };

export function openActivityStore(path: string) {
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS activity (
      routine TEXT NOT NULL,
      runId TEXT NOT NULL,
      outcome TEXT NOT NULL,
      summary TEXT NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      PRIMARY KEY (routine, runId)
    ) STRICT;
  `);

  const insert = database.prepare(`
    INSERT INTO activity (routine, runId, outcome, summary, source, recordedAt)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (routine, runId) DO NOTHING
    RETURNING *
  `);
  const find = database.prepare("SELECT * FROM activity WHERE routine = ? AND runId = ?");
  const recent = database.prepare(`
    SELECT * FROM activity WHERE routine = ?
    ORDER BY recordedAt DESC, rowid DESC LIMIT 20
  `);

  return {
    record(entry: NewActivity) {
      const { routine, runId, outcome, summary, source } = entry;
      const saved = insert.get(routine, runId, outcome, summary, source, new Date().toISOString()) as Activity | undefined;
      if (saved) return { status: "created" as const, activity: saved };

      const existing = find.get(routine, runId) as Activity;
      const { recordedAt, ...savedEntry } = existing;
      if (!isDeepStrictEqual(savedEntry, entry)) {
        return { status: "conflict" as const };
      }
      return { status: "replayed" as const, activity: { ...savedEntry, recordedAt } };
    },
    list(routine: string) {
      return { activity: recent.all(routine) as Activity[] };
    },
    close() {
      database.close();
    },
  };
}
