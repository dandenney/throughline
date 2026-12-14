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

On the Hermes host, register the Throughline MCP endpoint with the writer token. If Throughline runs on the same machine, use the loopback URL.

```sh
hermes mcp add throughline --url http://127.0.0.1:8787/mcp
```

Select bearer authentication in the terminal prompt and supply the writer token there. Retain the job's existing toolsets and add `mcp-throughline` to that job's `enabled_toolsets`. Keep this writer toolset out of the Discord platform toolsets so routine writes belong to the scheduled job.

When the chosen job finishes, have it call `mcp_throughline_record_activity` with its stable run ID, actual outcome, short shareable summary, and source. The tool takes the routine from the writer's grant. Hermes can confirm what was saved in its existing Discord delivery after the tool succeeds. [Hermes MCP toolsets](https://hermesagent.com/docs/user-guide/features/mcp#toolsets) · [Hermes cron toolsets](https://hermesagent.com/docs/user-guide/features/cron#toolsets-available-to-cron-jobs)

A script-based job can send the following JSON to `POST /api/activity` instead. Pass the token as a Bearer credential via the Authorization header and keep it in the job's environment or secret store.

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
