# Run Throughline on the Mac mini

Run Throughline as a macOS LaunchDaemon so it can start before login. The service runs as the non-root macOS account that prepares its configuration. Keep the checkout and the Node binary at paths that account can reach after a restart. [Apple launchd documentation](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

## Prepare the local service

On the mini, check out the Throughline branch you want to run and install the production dependencies using Node 24 or later. Run these commands from that checkout as the account that will run the service.

```sh
npm ci --omit=dev
state_dir="$HOME/Library/Application Support/Throughline"
umask 077
mkdir -p "$state_dir"
chmod 700 "$state_dir"
touch "$state_dir/service.env"
chmod 600 "$state_dir/service.env"
```

Fill in `service.env` on the mini. Use separate random values for the writer, reader, and optional owner tokens. Set `THROUGHLINE_ROUTINE` to the job's routine name and `THROUGHLINE_TIME_ZONE` to your local time zone, such as `America/Chicago`. See the [service settings](activity-handoff.md#run-throughline) and the [Side-by-Side connection settings](side-by-side.md#configure-throughline).

The daemon runs with the state directory as its working directory. The default SQLite file and service logs stay in that directory, and the plist contains only the path to the secret file. If you already have a Throughline database you want to use, set `THROUGHLINE_DB_PATH` to its absolute path.

## Install and start the daemon

Render and lint the plist from your usual user account. Pass a stable absolute path to Node, such as the Homebrew symlink, so the service can find it after an upgrade.

```sh
node scripts/render-macos-service.mjs "$state_dir" "$(command -v node)" > "$state_dir/com.throughline.server.plist"
plutil -lint "$state_dir/com.throughline.server.plist"
```

Install the linted file and start the service from an administrator session:

```sh
sudo install -m 0644 -o root -g wheel "$state_dir/com.throughline.server.plist" /Library/LaunchDaemons/com.throughline.server.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.throughline.server.plist
sudo launchctl print system/com.throughline.server
```

The job stays running and restarts if it exits. Look in `$state_dir/stdout.log` for the loopback listening address and `$state_dir/stderr.log` for startup errors. To restart after changing code or `service.env`, use `sudo launchctl kickstart -k system/com.throughline.server`. To stop it for maintenance, use `sudo launchctl bootout system/com.throughline.server`; bootstrap it again to resume.

## Verify the live handoff

1. Set up [one existing Hermes job](activity-handoff.md#record-a-hermes-run) against the loopback endpoint and verify its Activity. For the [silent daily backup](activity-handoff.md#hermes-daily-full-backup-on-the-mac-mini), match the archive name to the Activity source.
2. Configure the [Cloudflare tunnel and Codex reader](activity-handoff.md#read-from-outside-the-home-network). Run the tunnel as a service on the mini so it also resumes after boot. [Cloudflare macOS service setup](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/macos/)
3. Complete the phone-hotspot test from a fresh Codex chat, then verify that the configured Side-by-Side reader returns actual upcoming events.

## Open the private owner dashboard

Set a distinct `THROUGHLINE_OWNER_TOKEN` in `service.env` and restart Throughline. If you are setting up local-only browser access, open `http://127.0.0.1:8787/dashboard` (adjust the port if configured) and sign in with the owner token. The dashboard reads the existing Activity for the configured Hermes routine. Expand the successful runs to inspect their individual sources and recording times.

For phone or remote use, route the dashboard through your private HTTPS ingress. Configure `THROUGHLINE_DASHBOARD_ORIGIN` to the full browser origin, such as `https://throughline.example.com` without a trailing slash. Forward `/dashboard` and its subpaths to the loopback service, preserving the browser's Host header. After configuring the origin, use that HTTPS URL on both desktop and phone. The dashboard sets Secure session cookies in this mode. If your MCP ingress uses service-token-only access, use a browser-accessible private route for the owner dashboard. Keep the existing MCP and Hermes endpoints available for their authorized clients.

Verify the newest recorded Hermes backup against the archive named in its source. Confirm the dashboard opens from desktop and phone, then use the existing live handoff check for the fresh Codex reader.

## Grant a project-scoped Codex Recap capture

Set `THROUGHLINE_CODEX_RECAP_ITEM` to the ID of an existing project and
`THROUGHLINE_CODEX_RECAP_TOKEN` to a distinct random base64url token of at least
32 characters, then restart Throughline. Keep the token in the harness's
credential environment. Use the server's `/mcp` endpoint over an ingress that
forwards the scoped credential. The MacBook reader relay uses its separate
reader credential.

The scoped identity exposes `save_recap` with fields for the capture ID,
current state, unresolved work, next step, and source. Throughline supplies the
project and Codex attribution. Reuse the capture ID when retrying. Open the
project and the Codex entry under Harnesses in the owner dashboard to verify
the capture. In a fresh chat, use the reader credential and `get_recap` with
the project ID to resume.

## Capture a Devin task outcome

Set `THROUGHLINE_DEVIN_TOKEN` to a distinct random base64url token of at least
32 characters, then restart Throughline. Store the token in the capture
client's credential environment. For direct remote submission, set
`THROUGHLINE_DEVIN_INGRESS_PORT=8788` and restart. Publish a dedicated HTTPS
hostname with an exact `^/mcp$` Cloudflare Tunnel route to
`http://127.0.0.1:8788`. Use a hostname with active public DNS and TLS. The
listener accepts only `POST /mcp` with the Devin bearer token. The existing
owner dashboard and MacBook reader relay use separate private routes.

Call `record_devin_outcome` on task handoff. Supply the session's stable
`runId`, an outcome of `succeeded` or `blocked`, a short summary, and the
HTTPS Devin session or pull request URL. Include `nextAction` when blocked
and `itemId` when a Throughline project is known. Reuse the run ID when
retrying the same handoff. The owner dashboard shows the capture under
Harnesses → Devin and in the linked project's Related Activity.

## Capture a Claude session outcome

Set `THROUGHLINE_CLAUDE_TOKEN` in `service.env` to a distinct random
base64url token of at least 32 characters and restart Throughline. Use
the private `/mcp` endpoint that forwards the Claude bearer token. For
Claude Code on the mini, use `http://127.0.0.1:8787/mcp` with the
configured port.

Add the following server entry under `mcpServers` in the project's
`.mcp.json`. Make `THROUGHLINE_CLAUDE_MCP_URL` and
`THROUGHLINE_CLAUDE_TOKEN` available in Claude Code's environment and use
`/mcp` to verify the connection. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)

```json
{
  "mcpServers": {
    "throughline": {
      "type": "http",
      "url": "${THROUGHLINE_CLAUDE_MCP_URL}",
      "headers": { "Authorization": "Bearer ${THROUGHLINE_CLAUDE_TOKEN}" }
    }
  }
}
```

During an existing Claude session, ask Claude to record its conclusion or
blocker in Throughline. Supply a shareable HTTPS reference such as a Claude
share link, issue, or pull request. Include the Throughline project ID
if known. Claude calls `record_claude_outcome` with a short summary,
`concluded` or `blocked`, and a stable `runId` to reuse on retries.
You can also include that request in the task instructions.

If the session suggests a course of action for an existing project, ask
Claude to call `save_proposal` with the project ID, suggestion, stable
Proposal ID, and shareable source. Verify the outcome, source, and
recording time under Harnesses → Claude and the linked project's Related
Activity. You can attach unmatched Activity later. The Proposal appears
under Decisions for you to consider and adopt.
