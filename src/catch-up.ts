import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { createActivityStore } from "./activity.ts";
import type { createProposalStore } from "./proposal.ts";
import type { createRecapStore } from "./recap.ts";
import { DAY_MS } from "./calendar.ts";
import type { Calendar } from "./calendar.ts";
import { withWriteTransaction } from "./database.ts";

export const catchUpInput = z.strictObject({ requestId: z.string().trim().min(1).max(200) });

type Stores = {
  activity: ReturnType<typeof createActivityStore>;
  recaps: ReturnType<typeof createRecapStore>;
  proposals: ReturnType<typeof createProposalStore>;
};

export function createCatchUpStore(
  database: DatabaseSync,
  { activity, recaps, proposals }: Stores,
  routine: string,
  now: () => Date,
  calendar: Calendar,
) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS catch_up (
      requestId TEXT NOT NULL PRIMARY KEY,
      through TEXT NOT NULL,
      snapshot TEXT NOT NULL
    ) STRICT;
  `);

  const latest = database.prepare("SELECT through FROM catch_up ORDER BY rowid DESC LIMIT 1");
  const find = database.prepare("SELECT snapshot FROM catch_up WHERE requestId = ?");
  const insert = database.prepare("INSERT INTO catch_up (requestId, through, snapshot) VALUES (?, ?, ?)");

  function assemble(requestId: string, fromDate: number, throughDate: number) {
    const from = new Date(fromDate).toISOString();
    const through = new Date(throughDate).toISOString();
    const timeWindow = { startInclusive: from, endExclusive: through };
    const runs = activity.between(routine, timeWindow);
    const isRoutineSuccess = (run: (typeof runs)[number]) => run.outcome === "success" && !run.materialChange;
    const successes = runs.filter(isRoutineSuccess);
    const memoryChanges = [
      ...recaps.changes(timeWindow),
      ...proposals.changes(timeWindow),
    ].sort((a, b) => b.record.recordedAt.localeCompare(a.record.recordedAt));

    return {
      requestId,
      window: {
        from, through,
        startDate: calendar.date(fromDate),
        endDate: calendar.date(Math.max(fromDate, throughDate - 1)),
        timeZone: calendar.timeZone,
      },
      routineSuccesses: successes.length ? [{
        routine,
        count: successes.length,
        firstRecordedAt: successes[successes.length - 1].recordedAt,
        lastRecordedAt: successes[0].recordedAt,
        runs: successes.map(({ runId, recordedAt, source }) => ({ runId, recordedAt, source })),
      }] : [],
      notableActivity: runs.filter((run) => !isRoutineSuccess(run)),
      memoryChanges,
    };
  }

  return function catchUp(requestId: string) {
    return withWriteTransaction(database, () => {
      const previous = find.get(requestId) as { snapshot: string } | undefined;
      if (previous) return { status: "replayed" as const, report: JSON.parse(previous.snapshot) as ReturnType<typeof assemble> };
      const last = latest.get() as { through: string } | undefined;
      const current = now().getTime();
      const lastDate = last ? Date.parse(last.through) : current - 7 * DAY_MS;
      const report = assemble(requestId, lastDate, Math.max(current, lastDate));
      insert.run(requestId, report.window.through, JSON.stringify(report));
      return { status: "created" as const, report };
    });
  };
}
