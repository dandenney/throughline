import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";

const writer = "catch-up-writer-token-0000000000000";
const reader = "catch-up-reader-token-0000000000000";
const owner = "catch-up-owner-token-00000000000000";
const routine = "daily-update";

function request(url: URL, path: string, token: string, method = "GET", body?: unknown) {
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("Catch-up shares one durable window across authorized calls and excludes ordinary lookups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "throughline-catch-up-"));
  let date = new Date("2026-12-13T18:00:00.000Z");
  const options = {
    dbPath: join(dir, "memory.sqlite"), writer, reader, owner, routine, port: 0,
    now: () => date, timeZone: "America/Chicago",
  };
  const first = await startThroughline(options);
  let initial;
  try {
    assert.equal((await request(first.url, "/api/activity", reader)).status, 200);
    const initialResponse = await request(first.url, "/api/catch-ups", reader, "POST", { requestId: "first" });
    assert.equal(initialResponse.status, 201);
    initial = await initialResponse.json();
    assert.deepEqual(initial.window, {
      from: "2026-12-06T18:00:00.000Z", through: "2026-12-13T18:00:00.000Z",
      startDate: "2026-12-06", endDate: "2026-12-13", timeZone: "America/Chicago",
    });
  } finally {
    await first.close();
  }
  try {
    date = new Date("2026-12-14T18:00:00.000Z");
    const second = await startThroughline(options);
    try {
      assert.equal((await request(second.url, "/api/activity", reader)).status, 200);
      assert.equal((await request(second.url, "/api/catch-ups", writer, "POST", { requestId: "write-only" })).status, 403);
      const next = await request(second.url, "/api/catch-ups", owner, "POST", { requestId: "second" });
      assert.equal(next.status, 201);
      assert.equal((await next.json()).window.from, initial.window.through);
      const replay = await request(second.url, "/api/catch-ups", reader, "POST", { requestId: "first" });
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), initial);
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a fresh chat groups run successes, surfaces exceptions, and can look up an individual local date", async () => {
  let date = new Date("2026-12-05T18:00:00.000Z");
  const service = await startThroughline({
    dbPath: ":memory:", writer, reader, owner, routine, port: 0,
    now: () => date, timeZone: "America/Chicago",
  });
  const clients: Client[] = [];
  async function chat(name: string, token: string) {
    const client = new Client({ name, version: "0.1.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  async function log(runId: string, outcome = "success", materialChange?: boolean) {
    const response = await request(service.url, "/api/activity", writer, "POST", {
      routine, runId, outcome, materialChange, summary: `Run ${runId}`, source: `Hermes run ${runId}`,
    });
    assert.equal(response.status, 201);
    return response.json();
  }

  try {
    await log("before-window");
    for (const day of [6, 7, 8, 9, 10]) {
      date = new Date(`2026-12-${String(day).padStart(2, "0")}T18:00:00.000Z`);
      await log(`success-${day}`);
    }
    date = new Date("2026-12-11T18:00:00.000Z");
    const failure = await log("failed", "failure");
    date = new Date("2026-12-13T03:00:00.000Z");
    const change = await log("changed", "success", true);
    assert.equal(change.materialChange, true);
    const memory = await request(service.url, "/api/overview", owner, "PUT", {
      itemId: "reading-room", title: "Reading Room", kind: "project", tracked: true, source: "Owner update",
    });
    assert.equal(memory.status, 200);

    date = new Date("2026-12-13T18:00:00.000Z");
    const firstChat = await chat("first-reader", reader);
    const caught = await firstChat.callTool({ name: "catch_up", arguments: {} });
    const first = caught.structuredContent as {
      window: { through: string };
      routineSuccesses: unknown[];
      notableActivity: unknown[];
      memoryChanges: { type: string; record: { source: string } }[];
    };
    assert.deepEqual(first.routineSuccesses, [{
      routine, count: 5, firstRecordedAt: "2026-12-06T18:00:00.000Z", lastRecordedAt: "2026-12-10T18:00:00.000Z",
      runs: [10, 9, 8, 7, 6].map((day) => ({
        runId: `success-${day}`,
        source: `Hermes run success-${day}`,
        recordedAt: `2026-12-${String(day).padStart(2, "0")}T18:00:00.000Z`,
      })),
    }]);
    assert.deepEqual(first.notableActivity, [change, failure]);
    assert.deepEqual(first.memoryChanges.map(({ type, record }) => [type, record.source]), [["overview-item", "Owner update"]]);
    const dated = await firstChat.callTool({ name: "list_activity", arguments: { date: "2026-12-12" } });
    assert.deepEqual(dated.structuredContent, { activity: [change] });

    // A run at the previous window's exclusive end belongs to the next Catch-up.
    await log("next-window");
    const lookedUp = await request(service.url, "/api/activity?date=2026-12-13", reader);
    assert.equal((await lookedUp.json()).activity[0].source, "Hermes run next-window");

    date = new Date("2026-12-14T18:00:00.000Z");
    const secondChat = await chat("second-reader", owner);
    const next = await secondChat.callTool({ name: "catch_up", arguments: {} });
    const second = next.structuredContent as { window: { from: string }; routineSuccesses: { count: number }[]; notableActivity: unknown[] };
    assert.equal(second.window.from, first.window.through);
    assert.equal(second.routineSuccesses[0].count, 1);
    assert.deepEqual(second.notableActivity, []);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
  }
});

test("Catch-up keeps the history of Activities recorded before the material-change field existed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "throughline-previous-db-"));
  const dbPath = join(directory, "memory.sqlite");
  const old = new DatabaseSync(dbPath);
  try {
    old.exec(`
      CREATE TABLE activity (
        routine TEXT NOT NULL, runId TEXT NOT NULL, outcome TEXT NOT NULL, summary TEXT NOT NULL,
        source TEXT NOT NULL, recordedAt TEXT NOT NULL, PRIMARY KEY (routine, runId)
      ) STRICT;
      INSERT INTO activity VALUES (
        'daily-update', 'old-run', 'success', 'Daily update completed', 'Legacy Hermes run',
        '2026-12-12T18:00:00.000Z'
      );
    `);
  } finally {
    old.close();
  }

  try {
    const service = await startThroughline({
      dbPath, writer, reader, owner, routine, port: 0, now: () => new Date("2026-12-13T18:00:00.000Z"),
    });
    try {
      const response = await request(service.url, "/api/catch-ups", reader, "POST", { requestId: "legacy" });
      assert.equal(response.status, 201);
      const report = await response.json();
      assert.equal(report.routineSuccesses[0].count, 1);
      const dated = await request(service.url, "/api/activity?date=2026-12-12", reader);
      const { activity } = await dated.json();
      assert.equal(activity[0].source, "Legacy Hermes run");
      assert.equal(activity[0].recordedAt, "2026-12-12T18:00:00.000Z");
    } finally {
      await service.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Catch-up preserves successive overview changes without reporting an identical retry", async () => {
  let date = new Date("2026-12-13T18:00:00.000Z");
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, owner, routine, port: 0, now: () => date });
  const base = { itemId: "reading-room", title: "Reading Room", kind: "project", tracked: true, source: "Owner note" };
  try {
    assert.equal((await request(service.url, "/api/overview", owner, "PUT", base)).status, 200);
    date = new Date("2026-12-14T17:00:00.000Z");
    await request(service.url, "/api/overview", owner, "PUT", { ...base, title: "Catalog" });
    date = new Date("2026-12-14T18:00:00.000Z");
    const restored = await (await request(service.url, "/api/overview", owner, "PUT", base)).json();
    date = new Date("2026-12-14T19:00:00.000Z");
    const retried = await (await request(service.url, "/api/overview", owner, "PUT", base)).json();
    assert.deepEqual(retried, restored);

    date = new Date("2026-12-15T18:00:00.000Z");
    const response = await request(service.url, "/api/catch-ups", reader, "POST", { requestId: "overview-history" });
    const catchUp = await response.json();
    assert.deepEqual(
      catchUp.memoryChanges.map(({ record }: { record: { title: string } }) => record.title),
      ["Reading Room", "Catalog", "Reading Room"],
    );
  } finally {
    await service.close();
  }
});
