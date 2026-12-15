import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { itemId } from "./recap.ts";
import { DAY_MS } from "./calendar.ts";
import type { Calendar, TimeWindow } from "./calendar.ts";

export const devinRoutine = "devin-task-outcome";
export const claudeRoutine = "claude-session-outcome";
export const sessionRoutines = {
  devin: devinRoutine,
  claude: claudeRoutine,
} as const;

export const shareableSource = z.string().trim().max(1000).refine((source) => {
  const url = URL.parse(source);
  return url?.protocol === "https:" && !url.username && !url.password;
}, "Provide a shareable HTTPS source URL.");

export const routineName = z.string().trim().min(1).max(100);

export const activityRunId = z.string().trim().min(1).max(200);

export const newActivity = z.strictObject({
  routine: routineName,
  runId: activityRunId,
  itemId: itemId.optional(),
  outcome: z.enum(["success", "failure"]),
  materialChange: z.boolean().optional().describe("Set true when this run reports a material change to show separately in Catch-up."),
  summary: z.string().trim().min(1).max(2000),
  source: z.string().trim().min(1).max(1000),
});

export const devinOutcomeInput = newActivity.pick({ runId: true, itemId: true, summary: true }).extend({
  outcome: z.enum(["succeeded", "blocked"]),
  source: z.string().trim().max(1000).refine((source) => {
    const url = URL.parse(source);
    if (!url || url.protocol !== "https:" || url.username || url.password) return false;
    return (url.host === "app.devin.ai" && /^\/sessions\/[^/]+\/?$/.test(url.pathname))
      || (url.host === "github.com" && /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(url.pathname));
  }, "Provide a Devin session or GitHub pull request URL."),
  nextAction: z.string().trim().min(1).max(1000).optional(),
}).refine(({ outcome, nextAction }) => outcome === "succeeded" || nextAction !== undefined, {
  message: "Provide a next action for a blocked task.",
});

export const claudeOutcomeInput = newActivity.pick({ runId: true, itemId: true, summary: true }).extend({
  outcome: z.enum(["concluded", "blocked"]),
  source: shareableSource,
  nextAction: z.string().trim().min(1).max(1000).optional(),
});

type NewActivity = z.infer<typeof newActivity> & { nextAction?: string };
type ActivityRow = Omit<NewActivity, "materialChange" | "itemId" | "nextAction"> & {
  materialChange: number; recordedAt: string; capturedItemId: string | null;
  nextAction: string | null; attachedItemId: string | null; matchedItemId: string | null;
};

export function isRoutineSuccess(run: { outcome: string; materialChange?: boolean }) {
  return run.outcome === "success" && !run.materialChange;
}

function readActivity({ materialChange, capturedItemId, attachedItemId, matchedItemId, nextAction, ...row }: ActivityRow, project = matchedItemId) {
  return { ...row, ...(materialChange ? { materialChange: true as const } : {}), ...(project ? { itemId: project } : {}), ...(nextAction ? { nextAction } : {}) };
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
      capturedItemId TEXT,
      nextAction TEXT,
      attachedItemId TEXT REFERENCES overview_item (itemId),
      PRIMARY KEY (routine, runId)
    ) STRICT;
  `);

  const columns = database.prepare("PRAGMA table_info(activity)").all();
  if (!columns.some(({ name }) => name === "materialChange")) {
    database.exec("ALTER TABLE activity ADD COLUMN materialChange INTEGER NOT NULL DEFAULT 0 CHECK (materialChange IN (0, 1))");
  }
  for (const [column, definition] of [
    ["capturedItemId", "TEXT"],
    ["nextAction", "TEXT"],
    ["attachedItemId", "TEXT REFERENCES overview_item (itemId)"],
  ]) {
    if (!columns.some(({ name }) => name === column)) {
      database.exec(`ALTER TABLE activity ADD COLUMN ${column} ${definition}`);
    }
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS activity_by_routine_and_date ON activity (routine, recordedAt);
    CREATE INDEX IF NOT EXISTS activity_by_project ON activity (routine, coalesce(attachedItemId, capturedItemId), recordedAt);
  `);

  const projectMatch = `(SELECT itemId FROM overview_item
    WHERE itemId = coalesce(activity.attachedItemId, activity.capturedItemId) AND kind = 'project') AS matchedItemId`;
  const insert = database.prepare(`
    INSERT INTO activity (routine, runId, outcome, summary, source, recordedAt, materialChange, capturedItemId, nextAction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (routine, runId) DO NOTHING
    RETURNING *, ${projectMatch}
  `);
  const find = database.prepare(`SELECT *, ${projectMatch} FROM activity WHERE routine = ? AND runId = ?`);
  const recent = database.prepare(`
    SELECT *, ${projectMatch} FROM activity WHERE routine = ?
    ORDER BY recordedAt DESC, rowid DESC LIMIT 20
  `);

  const sessionStreams = Object.values(sessionRoutines);
  const related = database.prepare(`
    SELECT *, ${projectMatch} FROM activity WHERE routine IN (?, ${sessionStreams.map(() => "?").join(", ")}) AND coalesce(attachedItemId, capturedItemId) = ?
    ORDER BY recordedAt DESC, rowid DESC LIMIT 20
  `);
  const attach = database.prepare(`
    UPDATE activity SET attachedItemId = ?
    WHERE routine = ? AND runId = ? AND (attachedItemId = ? OR NOT EXISTS (
        SELECT 1 FROM overview_item WHERE itemId = coalesce(activity.attachedItemId, activity.capturedItemId) AND kind = 'project'
      ))
      AND EXISTS (SELECT 1 FROM overview_item WHERE itemId = ? AND kind = 'project')
  `);

  const range = database.prepare(`
    SELECT *, ${projectMatch} FROM activity WHERE routine = ? AND recordedAt >= ? AND recordedAt < ?
    ORDER BY recordedAt DESC, rowid DESC
  `);

  return {
    attach(routine: string, runId: string, project: string) {
      return attach.run(project, routine, runId, project, project).changes === 1;
    },
    related(routine: string, project: string) {
      return (related.all(routine, ...sessionStreams, project) as ActivityRow[]).map((row) => readActivity(row));
    },
    record({ materialChange = false, ...entry }: NewActivity) {
      const { routine, runId, outcome, summary, source } = entry;
      const project = entry.itemId ?? null;
      const row = insert.get(
        routine, runId, outcome, summary, source, now().toISOString(), Number(materialChange), project, entry.nextAction ?? null,
      ) as ActivityRow | undefined;
      if (row) return { status: "created" as const, activity: readActivity(row) };

      const existing = find.get(routine, runId) as ActivityRow;
      // An owner attachment does not change the original capture's retry identity.
      const { recordedAt, ...savedEntry } = readActivity(existing, existing.capturedItemId);
      const expected = { ...entry, ...(materialChange ? { materialChange: true } : {}) };
      if (!isDeepStrictEqual(savedEntry, expected)) {
        return { status: "conflict" as const };
      }
      return { status: "replayed" as const, activity: readActivity(existing) };
    },
    list(routine: string, day?: string) {
      if (!day) return { activity: (recent.all(routine) as ActivityRow[]).map((row) => readActivity(row)) };
      // Search the UTC day plus its neighbors, then apply the configured calendar.
      const center = Date.parse(day);
      return {
        activity: (range.all(
          routine, new Date(center - DAY_MS).toISOString(), new Date(center + 2 * DAY_MS).toISOString(),
        ) as ActivityRow[]).filter((row) => calendar.date(row.recordedAt) === day).map((row) => readActivity(row)),
      };
    },
    between(routine: string, { startInclusive, endExclusive }: TimeWindow) {
      return (range.all(routine, startInclusive, endExclusive) as ActivityRow[]).map((row) => readActivity(row));
    },
  };
}
