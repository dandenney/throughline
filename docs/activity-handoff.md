# Activity handoff

Throughline records the outcome of one Hermes routine and lets an authorized Codex chat read its Activity over MCP.

## Run Throughline

Run `npm ci` with Node.js 24 or later. Set these environment variables before starting the service with `npm start`.

| Variable | Purpose |
| --- | --- |
| `THROUGHLINE_WRITER_TOKEN` | Token for the Hermes job |
| `THROUGHLINE_READER_TOKEN` | Separate token for the personal Codex reader |
| `THROUGHLINE_OWNER_TOKEN` | Optional separate token for Recaps, the overview, decisions, and exercise check-ins |
| `THROUGHLINE_PROPOSAL_TOKEN` | Optional token for an agent that can save Proposals for one item |
| `THROUGHLINE_PROPOSAL_ITEM` | Existing item ID granted to that Proposal writer |
| `THROUGHLINE_ROUTINE` | Name of the routine the writer can record |
| `THROUGHLINE_PORT` | Loopback port, default `8787` |
| `THROUGHLINE_DB_PATH` | SQLite file, default `.throughline/activity.sqlite` |
| `THROUGHLINE_TIME_ZONE` | Calendar dates for Catch-up, individual runs, and exercise, default `UTC`. Use `America/Chicago` for Central time. |

Generate each token independently with `openssl rand -hex 32`. The process listens on loopback. If the two agents run on different machines, use a private HTTPS endpoint or authenticated tunnel that forwards to that loopback port. Keep the database on persistent storage.

For a service that starts with the Mac mini, follow the [Mac mini deployment guide](mac-mini.md).

## Record a Hermes run

On the Hermes host, register the Throughline MCP endpoint with the writer token. If Throughline runs on the same machine, use the loopback URL.

```sh
hermes mcp add throughline --url http://127.0.0.1:8787/mcp
```

Select bearer authentication in the terminal prompt and supply the writer token there. Retain the job's existing toolsets and add `mcp-throughline` to that job's `enabled_toolsets`. Keep this writer toolset out of the Discord platform toolsets so routine writes belong to the scheduled job.

When the chosen job finishes, have it call `mcp_throughline_record_activity` with its stable run ID, actual outcome, short shareable summary, and source. Set `materialChange: true` when the run reports an important change that should stand on its own in Catch-up. The tool takes the routine from the writer's grant. Hermes can confirm what was saved in its existing Discord delivery after the tool succeeds. [Hermes MCP toolsets](https://hermesagent.com/docs/user-guide/features/mcp#toolsets) · [Hermes cron toolsets](https://hermesagent.com/docs/user-guide/features/cron#toolsets-available-to-cron-jobs)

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

Use the configured routine name and a stable run ID for each execution. Prefer the scheduler’s per-run ID when available. Outcomes are `success` or `failure`. Set `materialChange` to `true` for a meaningful change that should appear on its own in Catch-up. The source can be a URL to the run or a readable run reference. An accepted record includes its UTC recording time. Retrying the same payload for a run returns the original record. A different payload with the same run ID returns HTTP 409.

### Hermes daily full backup on the Mac mini

The script-only job uses [the backup reporter](../scripts/report-hermes-backup.py) and the routine `hermes-daily-backup`. Keep the checkout at `$HOME/Projects/throughline`. Set up `backup-writer.json` beside `service.env` with mode 0600. It contains only the writer token under `token` and the numeric loopback port under `port`. Refresh it when either setting changes. Never put credentials in the backup script or archive.

In `~/.hermes/scripts/hermes-daily-backup.sh`, move the archive timestamp and cleanup trap to immediately after `umask 077`, replacing the original timestamp assignment and EXIT trap with this block.

```bash
stamp="$(date '+%Y%m%d-%H%M%S')"
finish_backup() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -n "${log_file:-}" ]]; then rm -f "$log_file"; fi
  local state="$HOME/Library/Application Support/Throughline"
  python3 "$HOME/Projects/throughline/scripts/report-hermes-backup.py" \
    "$state/backup-writer.json" "$stamp" "$status" 2>>"$state/backup-reporter.log"
  exit "$status"
}
log_file=""
trap finish_backup EXIT
```

The backup script uses its archive basename without the extension as the run ID. Retrying the report reuses that ID. Running the backup again creates a separate archive and Activity.

Keep the archive name `hermes-backup-$stamp.zip` and the existing nonempty-file check. Successful runs stay silent. The hook preserves the backup exit status and logs reporting errors to `backup-reporter.log` in the service directory. It does not queue failed submissions. To retry a verified outcome, run the following from the checkout with the original local archive timestamp and exit status (zero for success). Identical retries reuse the first recording time. A failure may have no archive.

```sh
python3 scripts/report-hermes-backup.py "$HOME/Library/Application Support/Throughline/backup-writer.json" "$stamp" "$status"
```

## Read from a fresh Codex chat

Give the personal Codex process the reader token in its environment. Register the Streamable HTTP endpoint using the variable name:

```sh
codex mcp add throughline --url http://127.0.0.1:8787/mcp \
  --bearer-token-env-var THROUGHLINE_READER_TOKEN
```

Open a fresh chat and ask, “What was the most recent outcome in Throughline? Include its source and recording time.” The `list_activity` tool returns up to 20 Activities for the configured routine, newest first. The same reader credential can use `GET /api/activity`.

## Seed and retrieve a Recap

Configure the owner token to enable Recap writes. In a trusted owner chat, connect the same MCP URL using `THROUGHLINE_OWNER_TOKEN` as the bearer-token environment variable. Use the reader token for chats that only need to retrieve memory.

Give the owner chat the item, current state, unresolved work, where to resume, and a shareable source. The source can be a link you choose to share or a readable reference such as “owner's manual recap.” Throughline saves the supplied reference as text. A new item stays out of the overview until you ask to track it. The chat uses `save_recap` to save the Recap and `set_overview_item` to manage what appears in the overview.

In a fresh reader chat, ask “What’s in the air?” or “Where should I pick up on this project?” The `get_overview` and `get_recap` tools include sources and recording times. Ask the owner chat to put an item away to remove it from the overview while keeping its saved Recaps.

## Review ideas and correct a Recap

Give a Proposal writer its own bearer token and assign it one existing item ID. Its `save_proposal` tool records an idea and its source for that item. In the owner chat, ask to see an item's Proposals and explicitly adopt the selected idea to save a Commitment. The `get_proposals` read tool shows both records, with separate sources and recording times.

To correct a Recap, tell the owner chat what changed and where the correction came from. The chat reads the current Recap and passes its capture ID to `correct_recap`. Throughline returns the corrected Recap as current and includes the earlier capture ID under `supersedesCaptureId`. Ask a later chat what it used and what the previous version said. It can find earlier versions with `get_recap_history` and inspect one with `get_recap`.

## Catch up from a different chat

Ask “What changed since I last checked Throughline?” from an authorized reader or owner chat. The first Catch-up covers a rolling seven days. Later requests start at the previous Catch-up's cutoff, even when you switch chats or credentials. The report states its dates and time zone, groups routine successes, and shows failures and material changes individually. It also includes recent changes to tracked items, Recaps, Proposals, and Commitments.

Ask “Did it run on December 12?” to see individual runs and their sources. A date lookup leaves the shared Catch-up window alone. The corresponding API operations are `POST /api/catch-ups` with a stable `requestId` for each explicit request and `GET /api/activity?date=YYYY-MM-DD`.

## Log pushups and situps

In a chat using the owner token, say “Log 25 pushups and 30 situps today.” You can also report either exercise or name another date. Throughline resolves an omitted date to the configured local date and leaves an omitted count unreported. An explicit zero stays in the record.

In a fresh reader chat, ask “How many pushups and situps did I log this week?” for separate totals and the sourced check-ins. The default is Monday through Sunday in the configured time zone. You can also ask for an inclusive date range.

To fix a count, ask the owner chat to correct the existing check-in. A correction creates a new version for that date and recalculates totals from the current counts. Ask what you originally logged to see earlier versions and their sources.

## Read from outside the home network

Use the Mac mini as the tunnel origin. Choose a hostname on your Cloudflare zone and create a self-hosted Access application for it with a **Service Auth** policy that grants the Codex reader's Cloudflare service token. Route the protected hostname through a named tunnel to `http://127.0.0.1:8787`. Hermes continues to use the loopback URL on the mini. [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) · [Cloudflare service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

On the reader machine, set the three credential variables in the environment that launches Codex. Use your chosen hostname in the MCP configuration:

```toml
[mcp_servers.throughline]
url = "https://throughline.example.com/mcp"
bearer_token_env_var = "THROUGHLINE_READER_TOKEN"
env_http_headers = { "CF-Access-Client-Id" = "THROUGHLINE_CF_CLIENT_ID", "CF-Access-Client-Secret" = "THROUGHLINE_CF_CLIENT_SECRET" }
```

Cloudflare checks the service token headers. Throughline checks the separate reader bearer token. The configuration stores environment variable names. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

1. Open the remote MCP URL without credentials and confirm Access blocks the request.
2. For the silent daily backup, compare the latest archive name with the result of `list_activity`. For jobs that send Discord receipts, check the receipt too.
3. Put the laptop on a phone hotspot. Start a fresh Codex chat and confirm it reports the same outcome, source, and recording time over the remote MCP connection.

## Verify

Run `npm run typecheck` and `npm test`. The integration tests use loopback and disposable storage to exercise restart persistence, credential scopes, retried runs, and the read from a fresh MCP client.

For the upcoming-events connection, see [Side-by-Side setup](side-by-side.md).
