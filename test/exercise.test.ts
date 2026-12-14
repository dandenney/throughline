import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";

const writer = "exercise-writer-token-0000000000000";
const reader = "exercise-reader-token-0000000000000";
const owner = "exercise-owner-token-00000000000000";
const options = {
  dbPath: ":memory:", writer, reader, owner, routine: "daily-update", port: 0,
  timeZone: "America/Chicago", now: () => new Date("2026-12-14T02:30:00.000Z"),
};

function request(url: URL, path: string, token: string, method = "GET", body?: unknown) {
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("the owner logs individual or combined counts on the local day and a reader gets separate weekly totals", async () => {
  const service = await startThroughline(options);
  try {
    const pushupsOnly = { checkInId: "first", pushups: 25, source: "Owner exercise chat" };
    for (const token of [writer, reader]) {
      assert.equal((await request(service.url, "/api/exercises/check-ins", token, "POST", pushupsOnly)).status, 403);
    }
    const seeded = await request(service.url, "/api/exercises/check-ins", owner, "POST", pushupsOnly);
    assert.equal(seeded.status, 201);
    const first = await seeded.json();
    assert.equal(first.date, "2026-12-13");
    assert.equal(first.pushups, 25);
    assert.equal(first.situps, null);
    assert.equal(first.source, "Owner exercise chat");
    assert.equal(first.recordedAt, "2026-12-14T02:30:00.000Z");

    for (const entry of [
      { checkInId: "both", date: "2026-12-12", pushups: 10, situps: 30, source: "Owner's Saturday note" },
      { checkInId: "zero", date: "2026-12-13", situps: 0, source: "Owner recorded zero situps" },
      { checkInId: "other-week", date: "2026-12-06", situps: 8, source: "Owner's previous week" },
    ]) {
      assert.equal((await request(service.url, "/api/exercises/check-ins", owner, "POST", entry)).status, 201);
    }
    const weekly = await request(service.url, "/api/exercises", reader);
    assert.equal(weekly.status, 200);
    const progress = await weekly.json();
    assert.deepEqual(progress.window, {
      startDate: "2026-12-07", endDate: "2026-12-13", timeZone: "America/Chicago",
    });
    assert.deepEqual(progress.totals, { pushups: 35, situps: 30 });
    assert.deepEqual(progress.checkIns.map(({ source }: { source: string }) => source), [
      "Owner recorded zero situps", "Owner exercise chat", "Owner's Saturday note",
    ]);
    assert.equal(progress.checkIns[0].situps, 0);
    assert.equal(progress.checkIns[0].pushups, null);

    const selected = await request(service.url, "/api/exercises?startDate=2026-12-06&endDate=2026-12-06", reader);
    assert.deepEqual((await selected.json()).totals, { pushups: 0, situps: 8 });
  } finally {
    await service.close();
  }
});

test("a fresh reader sees corrected totals and can inspect the original exercise check-in", async () => {
  const service = await startThroughline(options);
  const clients: Client[] = [];
  async function chat(name: string, token: string) {
    const client = new Client({ name, version: "0.1.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }

  try {
    const ownerChat = await chat("owner-chat", owner);
    const entry = { checkInId: "first", pushups: 25, situps: 30, source: "Owner exercise chat" };
    const saved = await ownerChat.callTool({ name: "log_exercise", arguments: entry });
    assert.equal(saved.isError, undefined);
    const correction = {
      checkInId: "first", versionId: "corrected", supersedesVersionId: "initial",
      pushups: 20, source: "Owner corrected the pushup count",
    };
    assert.equal((await request(service.url, "/api/exercises/corrections", reader, "POST", correction)).status, 403);
    const current = await ownerChat.callTool({ name: "correct_exercise", arguments: correction });
    assert.equal(current.isError, undefined);

    const fresh = await chat("fresh-reader", reader);
    const progress = await fresh.callTool({ name: "get_exercise_progress", arguments: {} });
    const report = progress.structuredContent as { totals: { pushups: number; situps: number }; checkIns: { source: string }[] };
    assert.deepEqual(report.totals, { pushups: 20, situps: 30 });
    assert.equal(report.checkIns[0].source, correction.source);
    assert.equal((await fresh.callTool({ name: "log_exercise", arguments: entry })).isError, true);
    const inspected = await fresh.callTool({ name: "get_exercise_history", arguments: { checkInId: "first" } });
    const { versions } = inspected.structuredContent as {
      versions: { pushups: number; source: string; recordedAt: string; versionId: string }[];
    };
    assert.deepEqual(versions.map(({ pushups, source, versionId }) => [pushups, source, versionId]), [
      [20, correction.source, "corrected"],
      [25, entry.source, "initial"],
    ]);
    assert.ok(versions.every(({ recordedAt }) => recordedAt === "2026-12-14T02:30:00.000Z"));
    const direct = await request(service.url, "/api/exercises/check-ins?checkInId=first", reader);
    assert.deepEqual(await direct.json(), inspected.structuredContent);

    const replay = await request(service.url, "/api/exercises/corrections", owner, "POST", correction);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), versions[0]);
    const stale = await request(service.url, "/api/exercises/corrections", owner, "POST", {
      ...correction, versionId: "stale", pushups: 5,
    });
    assert.equal(stale.status, 409);
    assert.deepEqual((await (await request(service.url, "/api/exercises", reader)).json()).totals, { pushups: 20, situps: 30 });
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
  }
});

test("retrying a check-in after restart and local midnight preserves the original date", async () => {
  const directory = await mkdtemp(join(tmpdir(), "throughline-exercise-"));
  let time = new Date("2026-12-14T05:55:00.000Z");
  const persistent = { ...options, dbPath: join(directory, "exercise.sqlite"), now: () => time };
  const entry = { checkInId: "before-midnight", situps: 10, source: "Owner's late workout" };
  let saved;
  try {
    const first = await startThroughline(persistent);
    try {
      const response = await request(first.url, "/api/exercises/check-ins", owner, "POST", entry);
      assert.equal(response.status, 201);
      saved = await response.json();
      assert.equal(saved.date, "2026-12-13");
    } finally {
      await first.close();
    }
    time = new Date("2026-12-14T06:05:00.000Z");
    const restarted = await startThroughline(persistent);
    try {
      const retried = await request(restarted.url, "/api/exercises/check-ins", owner, "POST", entry);
      assert.equal(retried.status, 200);
      assert.deepEqual(await retried.json(), saved);
      const currentWeek = await request(restarted.url, "/api/exercises", reader);
      assert.deepEqual((await currentWeek.json()).totals, { pushups: 0, situps: 0 });
      const yesterday = await request(restarted.url, "/api/exercises?startDate=2026-12-13&endDate=2026-12-13", reader);
      assert.deepEqual((await yesterday.json()).totals, { pushups: 0, situps: 10 });
    } finally {
      await restarted.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("weekly totals preserve large integer sums and distinguish unreported counts from reported zero", async () => {
  const service = await startThroughline(options);
  try {
    for (const entry of [
      { pushups: Number.MAX_SAFE_INTEGER, source: "Large synthetic count" },
      { pushups: 2, source: "Second synthetic count" },
    ]) {
      assert.equal((await request(service.url, "/api/exercises/check-ins", owner, "POST", entry)).status, 201);
    }
    let progress = await (await request(service.url, "/api/exercises", reader)).json();
    assert.deepEqual(progress.totals, { pushups: "9007199254740993", situps: 0 });
    assert.deepEqual(progress.reportedCheckIns, { pushups: 2, situps: 0 });

    assert.equal((await request(service.url, "/api/exercises/check-ins", owner, "POST", {
      situps: 0, source: "Owner explicitly reported zero",
    })).status, 201);
    progress = await (await request(service.url, "/api/exercises", reader)).json();
    assert.equal(progress.totals.situps, 0);
    assert.equal(progress.reportedCheckIns.situps, 1);
  } finally {
    await service.close();
  }
});
