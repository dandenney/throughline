import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { calendarDay, DAY_MS } from "./calendar.ts";
import type { Calendar } from "./calendar.ts";
import { withWriteTransaction } from "./database.ts";
import { memorySource } from "./recap.ts";

export const checkInId = z.string().trim().min(1).max(200);
const reps = z.int().nonnegative();

export const checkInInput = z.strictObject({
  checkInId: checkInId.optional(),
  date: calendarDay.optional(),
  pushups: reps.optional(),
  situps: reps.optional(),
  source: memorySource,
}).refine(({ pushups, situps }) => pushups !== undefined || situps !== undefined, {
  message: "Provide at least one exercise count.",
});

export const exerciseCorrectionInput = z.strictObject({
  checkInId,
  versionId: checkInId.optional(),
  supersedesVersionId: checkInId,
  pushups: reps.nullable().optional(),
  situps: reps.nullable().optional(),
  source: memorySource,
}).refine(({ pushups, situps }) => pushups !== undefined || situps !== undefined, {
  message: "Provide at least one changed count.",
});

export const exerciseWindowInput = z.strictObject({
  startDate: calendarDay.optional(),
  endDate: calendarDay.optional(),
}).refine(({ startDate, endDate }) => {
  if (startDate === undefined && endDate === undefined) return true;
  return startDate !== undefined && endDate !== undefined && startDate <= endDate;
}, { message: "Provide both dates in chronological order." });

type CheckIn = {
  checkInId: string;
  versionId: string;
  supersedesVersionId: string | null;
  date: string;
  pushups: number | null;
  situps: number | null;
  source: string;
  recordedAt: string;
};

function weekOf(today: string) {
  const date = Date.parse(today);
  const weekday = new Date(date).getUTCDay();
  const monday = date - ((weekday + 6) % 7) * DAY_MS;
  return {
    startDate: new Date(monday).toISOString().slice(0, 10),
    endDate: new Date(monday + 6 * DAY_MS).toISOString().slice(0, 10),
  };
}

function jsonInteger(total: bigint) {
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : total.toString();
}

export function createExerciseStore(database: DatabaseSync, now: () => Date, calendar: Calendar) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS exercise_check_in (
      checkInId TEXT NOT NULL,
      versionId TEXT NOT NULL,
      supersedesVersionId TEXT,
      date TEXT NOT NULL,
      pushups INTEGER CHECK (pushups >= 0),
      situps INTEGER CHECK (situps >= 0),
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      PRIMARY KEY (checkInId, versionId),
      UNIQUE (checkInId, supersedesVersionId),
      FOREIGN KEY (checkInId, supersedesVersionId)
        REFERENCES exercise_check_in (checkInId, versionId),
      CHECK (pushups IS NOT NULL OR situps IS NOT NULL),
      CHECK (supersedesVersionId IS NULL OR versionId <> supersedesVersionId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS exercise_check_in_by_date ON exercise_check_in (date);
  `);
  const find = database.prepare("SELECT * FROM exercise_check_in WHERE checkInId = ? AND versionId = ?");
  const insert = database.prepare(`
    INSERT INTO exercise_check_in (checkInId, versionId, supersedesVersionId, date, pushups, situps, source, recordedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `);
  const revisions = database.prepare("SELECT * FROM exercise_check_in WHERE checkInId = ? ORDER BY rowid DESC");
  const currentVersions = `
    SELECT current.*
    FROM exercise_check_in current
    WHERE NOT EXISTS (
      SELECT 1 FROM exercise_check_in newer
      WHERE newer.checkInId = current.checkInId AND newer.supersedesVersionId = current.versionId
    )
  `;
  const latest = database.prepare(`${currentVersions} AND current.checkInId = ?`);
  const byDate = database.prepare(`
    ${currentVersions} AND current.date BETWEEN ? AND ?
    ORDER BY current.date DESC, current.rowid DESC
  `);

  return {
    log(input: z.infer<typeof checkInInput>) {
      return withWriteTransaction(database, () => {
        const id = input.checkInId ?? randomUUID();
        const currentTime = now().getTime();
        const initial = find.get(id, "initial") as CheckIn | undefined;
        const date = input.date ?? initial?.date ?? calendar.date(currentTime);
        const pushups = input.pushups ?? null;
        const situps = input.situps ?? null;
        if (initial) {
          if (initial.date !== date || initial.pushups !== pushups || initial.situps !== situps || initial.source !== input.source) {
            return { status: "conflict" as const };
          }
          return { status: "replayed" as const, checkIn: initial };
        }
        const checkIn = insert.get(id, "initial", null, date, pushups, situps, input.source, new Date(currentTime).toISOString()) as CheckIn;
        return { status: "created" as const, checkIn };
      });
    },
    correct(input: z.infer<typeof exerciseCorrectionInput>) {
      return withWriteTransaction(database, () => {
        const { checkInId, supersedesVersionId, source } = input;
        const versionId = input.versionId ?? randomUUID();
        const base = find.get(checkInId, supersedesVersionId) as CheckIn | undefined;
        if (!base) return { status: "unknown-version" as const };
        const pushups = input.pushups === undefined ? base.pushups : input.pushups;
        const situps = input.situps === undefined ? base.situps : input.situps;
        if (pushups === null && situps === null) return { status: "missing-count" as const };

        const prior = find.get(checkInId, versionId) as CheckIn | undefined;
        if (prior) {
          if (prior.supersedesVersionId !== supersedesVersionId || prior.pushups !== pushups || prior.situps !== situps || prior.source !== source) {
            return { status: "conflict" as const };
          }
          return { status: "replayed" as const, checkIn: prior };
        }
        const current = latest.get(checkInId);
        if (current?.versionId !== supersedesVersionId) return { status: "stale" as const };
        const checkIn = insert.get(
          checkInId, versionId, supersedesVersionId, base.date, pushups, situps, source, now().toISOString(),
        ) as CheckIn;
        return { status: "created" as const, checkIn };
      });
    },
    history(checkInId: string) {
      return { versions: revisions.all(checkInId) as CheckIn[] };
    },
    progress({ startDate, endDate }: z.infer<typeof exerciseWindowInput>) {
      const window = startDate && endDate ? { startDate, endDate } : weekOf(calendar.date(now().getTime()));
      const checkIns = byDate.all(window.startDate, window.endDate) as CheckIn[];
      const totals = { pushups: 0n, situps: 0n };
      const reportedCheckIns = { pushups: 0, situps: 0 };
      for (const checkIn of checkIns) {
        for (const exercise of ["pushups", "situps"] as const) {
          const count = checkIn[exercise];
          if (count === null) continue;
          totals[exercise] += BigInt(count);
          reportedCheckIns[exercise] += 1;
        }
      }
      return {
        window: { ...window, timeZone: calendar.timeZone },
        totals: { pushups: jsonInteger(totals.pushups), situps: jsonInteger(totals.situps) },
        reportedCheckIns,
        checkIns,
      };
    },
  };
}
