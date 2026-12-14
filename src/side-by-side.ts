import { Pool } from "pg";
import { z } from "zod";
import { calendarDay } from "./calendar.ts";

export type SideBySideSource = {
  upcomingUrl: string;
  readUpcoming(today: string): Promise<unknown>;
  close?(): Promise<void>;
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
      .map(({ url, title, ...event }) => {
        const eventUrl = url ? eventWebUrl(url) : null;
        return {
          ...event, title: title.replace(/\s+/g, " ").trim() || (eventUrl ? new URL(eventUrl).hostname : "Untitled"),
          eventUrl, source: { name: "Side-by-Side", url: upcomingUrl },
        };
      });
    return { status: "available" as const, events };
  } catch {
    return { status: "unavailable" as const, reason: "source-error" as const };
  }
}

export function createSideBySideFeed(apiUrl: string, token: string, upcomingUrl: string): SideBySideSource {
  const endpoint = URL.parse(apiUrl);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw new Error("Set an HTTPS URL for the Side-by-Side feed.");
  }
  if (!token.trim()) throw new Error("Set THROUGHLINE_API_TOKEN to the Side-by-Side feed token.");
  if (!eventWebUrl(upcomingUrl)) throw new Error("Set a web URL for the Side-by-Side Upcoming page.");

  return {
    upcomingUrl,
    async readUpcoming(today) {
      const url = new URL(endpoint);
      url.searchParams.set("from", today);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error("The Side-by-Side feed was unavailable.");
      return response.json();
    },
  };
}

export function createSideBySideSource(databaseUrl: string, upcomingUrl: string, ca?: string): SideBySideSource {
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
    ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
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
      // Bound retrieval to candidates that could still be in progress. The adapter
      // validates dates and orders the final result for every source.
      const result = await pool.query(`
        SELECT id::text, title, to_char(start_date, 'YYYY-MM-DD') AS "startDate",
          to_char(end_date, 'YYYY-MM-DD') AS "endDate", status, url
        FROM public.upcoming_events
        WHERE end_date >= $1::date
      `, [today]);
      return result.rows;
    },
    close: () => pool.end(),
  };
}
