import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";

const writer = "test-writer-credential-000000000000";
const reader = "test-reader-credential-000000000000";
const routine = "daily-update";
const activity = {
  routine,
  runId: "2026-12-13",
  outcome: "success",
  summary: "Daily update completed.",
  source: "Hermes daily update run for December 13",
};

function record(baseUrl: URL, entry = activity, token = writer) {
  return fetch(new URL("/api/activity", baseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(entry),
  });
}

function list(baseUrl: URL, token = reader) {
  return fetch(new URL("/api/activity", baseUrl), {
    headers: { authorization: `Bearer ${token}` },
  });
}

test("a recorded Activity is available to another identity after a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "throughline-test-"));
  const options = { dbPath: join(directory, "activity.sqlite"), writer, reader, routine, port: 0 };
  try {
    const first = await startThroughline(options);
    let saved;
    try {
      const response = await record(first.url);
      assert.equal(response.status, 201);
      saved = await response.json();
      assert.deepEqual(saved, { ...activity, recordedAt: saved.recordedAt });
      assert.equal(new Date(saved.recordedAt).toISOString(), saved.recordedAt);
    } finally {
      await first.close();
    }
    const second = await startThroughline(options);
    try {
      const response = await list(second.url);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { activity: [saved] });
    } finally {
      await second.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the writer can record only for its assigned routine and the reader cannot write", async () => {
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, routine, port: 0 });
  try {
    assert.equal((await record(service.url, { ...activity, routine: "other-routine" })).status, 403);
    assert.equal((await record(service.url, activity, reader)).status, 403);
    assert.equal((await list(service.url, writer)).status, 403);
    assert.equal((await list(service.url, "unknown")).status, 401);
    assert.deepEqual(await (await list(service.url)).json(), { activity: [] });
    assert.equal((await record(service.url)).status, 201);
  } finally {
    await service.close();
  }
});

test("a retried run returns the same Activity and a conflicting retry preserves it", async () => {
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, routine, port: 0 });
  try {
    const responses = await Promise.all([record(service.url), record(service.url)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
    const [first, retry] = await Promise.all(responses.map((response) => response.json()));
    assert.deepEqual(retry, first);
    assert.equal((await record(service.url, { ...activity, outcome: "failure" })).status, 409);
    assert.deepEqual(await (await list(service.url)).json(), { activity: [first] });
  } finally {
    await service.close();
  }
});

test("a new MCP reader can retrieve the sourced Activity saved through the API", async () => {
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, routine, port: 0 });
  const mcpUrl = new URL("/mcp", service.url);
  const client = new Client({ name: "fresh-reader", version: "0.1.0" });
  try {
    const saved = await (await record(service.url)).json();
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((definition) => definition.name).sort(), ["catch_up", "get_exercise_history", "get_exercise_progress", "get_overview", "get_proposals", "get_recap", "get_recap_history", "get_upcoming", "list_activity"]);
    assert.equal((await client.callTool({ name: "record_activity", arguments: activity })).isError, true);
    const result = await client.callTool({ name: "list_activity" });
    assert.deepEqual(result.structuredContent, { activity: [saved] });
  } finally {
    await client.close();
    await service.close();
  }
});

test("a Hermes MCP writer records an outcome only for its assigned routine", async () => {
  const service = await startThroughline({ dbPath: ":memory:", writer, reader, routine, port: 0 });
  const client = new Client({ name: "hermes-writer", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${writer}` } },
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((definition) => definition.name), ["record_activity"]);
    assert.equal((await client.callTool({ name: "list_activity" })).isError, true);

    const { runId, outcome, summary, source } = activity;
    assert.equal((await client.callTool({
      name: "record_activity",
      arguments: { runId, outcome, summary, source, routine: "other-routine" },
    })).isError, true);
    const result = await client.callTool({
      name: "record_activity",
      arguments: { runId, outcome, summary, source },
    });
    assert.equal(result.isError, undefined);
    const { activity: [saved] } = await (await list(service.url)).json();
    assert.deepEqual(saved, { ...activity, recordedAt: saved.recordedAt });
    assert.deepEqual(result.structuredContent, { activity: saved });
  } finally {
    await client.close();
    await service.close();
  }
});
