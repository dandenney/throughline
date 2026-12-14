import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createSideBySideSource } from "./side-by-side.ts";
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
const routine = process.env.THROUGHLINE_ROUTINE?.trim();
const timeZone = process.env.THROUGHLINE_TIME_ZONE;
const sideBySideDatabaseUrl = process.env.THROUGHLINE_SIDE_BY_SIDE_DATABASE_URL;
const sideBySideUpcomingUrl = process.env.THROUGHLINE_SIDE_BY_SIDE_UPCOMING_URL;
const sideBySideCaFile = process.env.THROUGHLINE_SIDE_BY_SIDE_CA_FILE;
if ((sideBySideDatabaseUrl === undefined) !== (sideBySideUpcomingUrl === undefined)) {
  throw new Error("Set both the Side-by-Side database URL and Upcoming page URL to connect events.");
}
const sideBySide = sideBySideDatabaseUrl !== undefined && sideBySideUpcomingUrl !== undefined
  ? createSideBySideSource(sideBySideDatabaseUrl, sideBySideUpcomingUrl, sideBySideCaFile ? await readFile(sideBySideCaFile, "utf8") : undefined)
  : undefined;
const port = Number(process.env.THROUGHLINE_PORT ?? 8787);
if (!routine) throw new Error("Set THROUGHLINE_ROUTINE to the writer's assigned routine.");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("THROUGHLINE_PORT must be a valid TCP port.");
}

process.umask(0o077);
const dbPath = resolve(process.env.THROUGHLINE_DB_PATH ?? ".throughline/activity.sqlite");
await mkdir(dirname(dbPath), { recursive: true });
const service = await startThroughline({ dbPath, writer, reader, owner, proposalWriter, routine, timeZone, sideBySide, port });
console.log(`Throughline listening at ${service.url.origin}`);

async function stop() {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  try {
    await service.close();
  } finally {
    await sideBySide?.close();
  }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
