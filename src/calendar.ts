import { z } from "zod";

export const calendarDay = z.iso.date();
export type TimeWindow = { startInclusive: string; endExclusive: string };
export const DAY_MS = 24 * 60 * 60 * 1000;

export function createCalendar(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });

  return {
    timeZone: formatter.resolvedOptions().timeZone,
    date(instant: string | number) {
      const parts = formatter.formatToParts(new Date(instant));
      const get = (name: Intl.DateTimeFormatPartTypes) => parts.find(({ type }) => type === name)?.value;
      return [get("year"), get("month"), get("day")].join("-");
    },
  };
}

export type Calendar = ReturnType<typeof createCalendar>;
