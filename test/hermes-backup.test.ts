import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startThroughline } from "../src/server.ts";

const writer = "test-backup-writer-credential-000000";
const reader = "test-backup-reader-credential-000000";

test("Hermes reports sourced backup outcomes quietly and retries without duplication", async (t) => {
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, routine: "hermes-daily-backup", port: 0 });
  t.after(() => service.close());
  const dir = await mkdtemp(join(tmpdir(), "backup-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, "writer.json");
  await writeFile(config, JSON.stringify({ token: writer, port: Number(service.url.port) }));
  const report = (stamp: string, status: string) => promisify(execFile)("python3", [
    "scripts/report-hermes-backup.py", config, stamp, status,
  ]);
  const list = async () => {
    const response = await fetch(new URL("/api/activity", service.url), {
      headers: { authorization: `Bearer ${reader}` },
    });
    assert.equal(response.status, 200);
    return (await response.json()).activity;
  };
  for (let i = 0; i < 2; i++) {
    const result = await report("20261212-003008", "0");
    assert.equal(result.stdout + result.stderr, "");
  }
  const records = await list();
  assert.equal(records.length, 1);
  assert.equal(records[0].runId, "hermes-backup-20261212-003008");
  assert.equal(records[0].outcome, "success");
  assert.match(records[0].source, /hermes-backup-20261212-003008.zip/);
  assert.ok(Date.parse(records[0].recordedAt));

  await report("20261213-003010", "1");
  const [failure] = await list();
  assert.equal(failure.outcome, "failure");
  assert.match(failure.summary, /failed/);
  assert.match(failure.source, /20261213-003010/);
  assert.doesNotMatch(failure.source, /zip/);
  await assert.rejects(report("20261213-003010", "0"), /could not record/);
  assert.equal((await list()).length, 2);
});
