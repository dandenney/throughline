import { Pool } from "pg";
import { z } from "zod";
import { calendarDay } from "./calendar.ts";

export type SideBySideSource = {
  upcomingUrl: string;
  readUpcoming(today: string): Promise<unknown>;
};

const eventRow = z.object({
  id: z.string().min(1),
  title: z.string(),
  startDate: calendarDay,
  endDate: calendarDay,
  status: z.enum(["tickets", "definitely", "maybe"]),
  url: z.string().nullable(),
}).refine(({ startDate, endDate }) => endDate >= startDate);

function eventWebUrl(value: string) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}

export async function upcomingEvents(source: SideBySideSource | undefined, today: string) {
  if (!source) return { status: "unavailable" as const, reason: "not-configured" as const };
  try {
    const upcomingUrl = eventWebUrl(source.upcomingUrl);
    if (!upcomingUrl) return { status: "unavailable" as const, reason: "source-error" as const };
    const rows = z.array(eventRow).parse(await source.readUpcoming(today));
    const events = rows
      .filter(({ endDate }) => endDate >= today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id))
      .map(({ url, ...event }) => ({
        ...event,
        source: { name: "Side-by-Side", url: (url && eventWebUrl(url)) || upcomingUrl },
      }));
    return { status: "available" as const, events };
  } catch {
    return { status: "unavailable" as const, reason: "source-error" as const };
  }
}

export function createSideBySideSource(databaseUrl: string, upcomingUrl: string) {
  const connection = URL.parse(databaseUrl);
  if (
    !connection || !["postgres:", "postgresql:"].includes(connection.protocol)
    || !connection.hostname || !connection.username || !connection.password || connection.pathname.length <= 1
  ) {
    throw new Error("Set a PostgreSQL URL with the dedicated Side-by-Side reader credential.");
  }
  if (!eventWebUrl(upcomingUrl)) {
    throw new Error("Set a web URL for the Side-by-Side Upcoming page.");
  }

  const pool = new Pool({
    host: connection.hostname.replace(/^\[|\]$/g, ""),
    port: connection.port ? Number(connection.port) : 5432,
    database: decodeURIComponent(connection.pathname.slice(1)),
    user: decodeURIComponent(connection.username),
    password: decodeURIComponent(connection.password),
    ssl: { rejectUnauthorized: true },
    max: 2,
    connectionTimeoutMillis: 3000,
    query_timeout: 5000,
    async onConnect(client) {
      const result = await client.query<{ can_write: boolean }>(`
        SELECT has_table_privilege('public.upcoming_events', 'INSERT,UPDATE,DELETE,TRUNCATE')
          OR has_any_column_privilege('public.upcoming_events', 'INSERT,UPDATE') AS can_write
      `);
      if (result.rows[0].can_write) throw new Error("Side-by-Side requires a read-only event role.");
    },
  });
  pool.on("error", () => console.warn("The Side-by-Side database connection was interrupted."));

  return {
    upcomingUrl,
    async readUpcoming(today: string) {
      const result = await pool.query(`
        SELECT id::text, title, to_char(start_date, 'YYYY-MM-DD') AS "startDate",
          to_char(end_date, 'YYYY-MM-DD') AS "endDate", status, url
        FROM public.upcoming_events
        WHERE end_date >= $1::date
        ORDER BY start_date, id
      `, [today]);
      return result.rows;
    },
    close: () => pool.end(),
  };
}
