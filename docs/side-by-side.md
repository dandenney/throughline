# Upcoming Side-by-Side events

Throughline reads upcoming events from Side-by-Side's authenticated feed. It uses the configured Throughline time zone to include today's events, future events, and date ranges still in progress. It retains the Side-by-Side planning status, cites the Upcoming page, and returns the event link when Side-by-Side has one.

## Configure Throughline

Set `THROUGHLINE_API_TOKEN` to the same feed token in the Side-by-Side deployment and [Throughline's Mac mini service environment](mac-mini.md#prepare-the-local-service). Restart Throughline after changing its environment. It sends the token as a bearer credential and supplies the local calendar date as the feed's `from` parameter.

Throughline defaults to `https://side-by-side-two.vercel.app/api/upcoming` and cites `https://side-by-side-two.vercel.app/` as the Upcoming page. Set `THROUGHLINE_SIDE_BY_SIDE_API_URL` or `THROUGHLINE_SIDE_BY_SIDE_UPCOMING_URL` to override these URLs.

From a fresh authorized Codex chat, ask “What’s coming up in Side-by-Side, and what happened recently?” The `get_upcoming` tool reports upcoming plans and recent Throughline Activity. It distinguishes an empty list from an unavailable source. The same result is available at `GET /api/upcoming`.

## Connect directly to PostgreSQL

If `THROUGHLINE_API_TOKEN` is unset, Throughline can still use the database connection. In the Side-by-Side database, create a dedicated login and grant only the event columns the integration reads. Run this once through an authorized administrator session. [Supabase database roles](https://supabase.com/docs/guides/database/postgres/roles)

```sql
BEGIN;
CREATE ROLE throughline_events_reader LOGIN NOINHERIT;
ALTER ROLE throughline_events_reader SET default_transaction_read_only = on;
ALTER ROLE throughline_events_reader SET statement_timeout = '4s';
GRANT USAGE ON SCHEMA public TO throughline_events_reader;
GRANT SELECT (id, title, start_date, end_date, status, url)
  ON public.upcoming_events TO throughline_events_reader;
CREATE POLICY throughline_events_select ON public.upcoming_events
  FOR SELECT TO throughline_events_reader USING (true);
COMMIT;
```

Set its password through a secure administrator session, such as psql's `\password throughline_events_reader` prompt, and keep it in the service's secret store.

| Variable | Value |
| --- | --- |
| `THROUGHLINE_SIDE_BY_SIDE_DATABASE_URL` | The Postgres connection URL for the dedicated login |
| `THROUGHLINE_SIDE_BY_SIDE_UPCOMING_URL` | The Side-by-Side Upcoming page URL, used as the source reference |
| `THROUGHLINE_SIDE_BY_SIDE_CA_FILE` | PEM file for the PostgreSQL server's CA when it requires a project-specific certificate |
| `THROUGHLINE_TIME_ZONE` | The owner's calendar time zone, for example `America/Chicago` |

Copy the database host and port from the Supabase Connect dialog. With the shared session pooler, use `throughline_events_reader.<project-ref>` as the username. With the direct connection, use `throughline_events_reader` and download the project CA from Supabase to the configured CA file. Throughline verifies the PostgreSQL server's TLS certificate. [Supabase connection options](https://supabase.com/docs/guides/database/connecting-to-postgres) · [Supabase SSL enforcement](https://supabase.com/docs/guides/platform/ssl-enforcement)
