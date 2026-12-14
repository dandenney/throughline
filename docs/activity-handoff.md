# Activity handoff

Throughline records the outcome of one Hermes routine and lets an authorized Codex chat read its Activity over MCP.

## Run Throughline

Run `npm ci` with Node.js 24 or later. Set these environment variables before starting the service with `npm start`.

| Variable | Purpose |
| --- | --- |
| `THROUGHLINE_WRITER_TOKEN` | Token for the Hermes job |
| `THROUGHLINE_READER_TOKEN` | Separate token for the personal Codex reader |
| `THROUGHLINE_ROUTINE` | Name of the routine the writer can record |
| `THROUGHLINE_PORT` | Loopback port, default `8787` |
| `THROUGHLINE_DB_PATH` | SQLite file, default `.throughline/activity.sqlite` |

Generate each token independently with `openssl rand -hex 32`. The process listens on loopback. If the two agents run on different machines, use a private HTTPS endpoint or authenticated tunnel that forwards to that loopback port. Keep the database on persistent storage.

## Record a Hermes run

From the selected job's completion step, send one JSON request to `POST /api/activity` with its writer token in the Authorization header as a Bearer credential. Keep the token in the job's environment or secret store. The job should report its actual outcome and a short shareable summary.

```json
{
  "routine": "daily-update",
  "runId": "daily-update-2026-12-13",
  "outcome": "success",
  "summary": "Daily update completed.",
  "source": "Hermes daily update run for December 13"
}
```

Use the configured routine name and a stable run ID from the scheduler for each execution. Outcomes are `success` or `failure`. The source can be a URL to the run or a readable run reference. An accepted record includes its UTC recording time. Retrying the same payload for a run returns the original record. A different payload with the same run ID returns HTTP 409.

## Read from a fresh Codex chat

Give the personal Codex process the reader token in its environment. Register the Streamable HTTP endpoint using the variable name:

```sh
codex mcp add throughline --url http://127.0.0.1:8787/mcp \
  --bearer-token-env-var THROUGHLINE_READER_TOKEN
```

Open a fresh chat and ask, “What was the most recent outcome in Throughline? Include its source and recording time.” The `list_activity` tool returns up to 20 Activities for the configured routine, newest first. The same reader credential can use `GET /api/activity`.

## Verify

Run `npm run typecheck` and `npm test`. The integration tests use loopback and disposable storage to exercise restart persistence, credential scopes, retried runs, and the read from a fresh MCP client.
