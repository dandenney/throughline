import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { startThroughline } from "./server.ts";

function requireToken(name: string) {
  const token = process.env[name];
  if (!token || !/^[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new Error(`${name} must be a base64url token of at least 32 characters.`);
  }
  return token;
}

const writer = requireToken("THROUGHLINE_WRITER_TOKEN");
const reader = requireToken("THROUGHLINE_READER_TOKEN");
const routine = process.env.THROUGHLINE_ROUTINE?.trim();
const port = Number(process.env.THROUGHLINE_PORT ?? 8787);
if (!routine) throw new Error("Set THROUGHLINE_ROUTINE to the writer's assigned routine.");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("THROUGHLINE_PORT must be a valid TCP port.");
}

process.umask(0o077);
const dbPath = resolve(process.env.THROUGHLINE_DB_PATH ?? ".throughline/activity.sqlite");
await mkdir(dirname(dbPath), { recursive: true });
const service = await startThroughline({ dbPath, writer, reader, routine, port });
console.log(`Throughline listening at ${service.url.origin}`);

async function stop() {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  await service.close();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
