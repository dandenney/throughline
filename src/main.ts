import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createSideBySideFeed, createSideBySideSource } from "./side-by-side.ts";
import type { SideBySideSource } from "./side-by-side.ts";
import { startThroughline } from "./server.ts";

const writer = process.env.THROUGHLINE_WRITER_TOKEN ?? "";
const reader = process.env.THROUGHLINE_READER_TOKEN ?? "";
const owner = process.env.THROUGHLINE_OWNER_TOKEN;
const proposalToken = process.env.THROUGHLINE_PROPOSAL_TOKEN;
const proposalItem = process.env.THROUGHLINE_PROPOSAL_ITEM;
if ((proposalToken === undefined) !== (proposalItem === undefined)) {
  throw new Error("Set both THROUGHLINE_PROPOSAL_TOKEN and THROUGHLINE_PROPOSAL_ITEM to grant proposal access.");
}
const proposalWriter = proposalToken !== undefined && proposalItem !== undefined
  ? { token: proposalToken, itemId: proposalItem }
  : undefined;
const codexRecapToken = process.env.THROUGHLINE_CODEX_RECAP_TOKEN;
const codexRecapItem = process.env.THROUGHLINE_CODEX_RECAP_ITEM;
if ((codexRecapToken === undefined) !== (codexRecapItem === undefined)) {
  throw new Error("Set both THROUGHLINE_CODEX_RECAP_TOKEN and THROUGHLINE_CODEX_RECAP_ITEM to grant Codex Recap access.");
}
const codexRecapWriter = codexRecapToken !== undefined && codexRecapItem !== undefined
  ? { token: codexRecapToken, itemId: codexRecapItem }
  : undefined;
const claudeWriter = process.env.THROUGHLINE_CLAUDE_TOKEN;
const devinWriter = process.env.THROUGHLINE_DEVIN_TOKEN;
const routine = process.env.THROUGHLINE_ROUTINE?.trim();
const timeZone = process.env.THROUGHLINE_TIME_ZONE;
const sideBySideToken = process.env.THROUGHLINE_API_TOKEN;
const sideBySideApiUrl = process.env.THROUGHLINE_SIDE_BY_SIDE_API_URL;
const sideBySideDatabaseUrl = process.env.THROUGHLINE_SIDE_BY_SIDE_DATABASE_URL;
const sideBySideUpcomingUrl = process.env.THROUGHLINE_SIDE_BY_SIDE_UPCOMING_URL;
const sideBySideCaFile = process.env.THROUGHLINE_SIDE_BY_SIDE_CA_FILE;
let sideBySide: SideBySideSource | undefined;
if (sideBySideToken !== undefined) {
  sideBySide = createSideBySideFeed(
    sideBySideApiUrl ?? "https://side-by-side-two.vercel.app/api/upcoming",
    sideBySideToken,
    sideBySideUpcomingUrl ?? "https://side-by-side-two.vercel.app/",
  );
} else if (sideBySideApiUrl !== undefined) {
  throw new Error("Set THROUGHLINE_API_TOKEN to use the Side-by-Side feed.");
} else if (sideBySideDatabaseUrl !== undefined && sideBySideUpcomingUrl !== undefined) {
  const ca = sideBySideCaFile ? await readFile(sideBySideCaFile, "utf8") : undefined;
  sideBySide = createSideBySideSource(sideBySideDatabaseUrl, sideBySideUpcomingUrl, ca);
} else if (sideBySideDatabaseUrl !== undefined || sideBySideUpcomingUrl !== undefined) {
  throw new Error("Set both the Side-by-Side database URL and Upcoming page URL to connect events.");
}
const devinIngressPort = process.env.THROUGHLINE_DEVIN_INGRESS_PORT === undefined
  ? undefined : Number(process.env.THROUGHLINE_DEVIN_INGRESS_PORT);
if (devinIngressPort !== undefined && (!Number.isInteger(devinIngressPort) || devinIngressPort < 1 || devinIngressPort > 65535)) {
  throw new Error("THROUGHLINE_DEVIN_INGRESS_PORT must be a valid TCP port.");
}
const port = Number(process.env.THROUGHLINE_PORT ?? 8787);
if (!routine) throw new Error("Set THROUGHLINE_ROUTINE to the writer's assigned routine.");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("THROUGHLINE_PORT must be a valid TCP port.");
}

process.umask(0o077);
const dbPath = resolve(process.env.THROUGHLINE_DB_PATH ?? ".throughline/activity.sqlite");
await mkdir(dirname(dbPath), { recursive: true });
const service = await startThroughline({ dbPath, writer, reader, owner, proposalWriter, codexRecapWriter, claudeWriter, devinWriter, devinIngressPort, routine, timeZone, sideBySide, port, dashboardOrigin: process.env.THROUGHLINE_DASHBOARD_ORIGIN });
console.log(`Throughline listening at ${service.url.origin}`);

async function stop() {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  try {
    await service.close();
  } finally {
    await sideBySide?.close?.();
  }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
