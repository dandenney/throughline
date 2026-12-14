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
const owner = "test-owner-credential-0000000000000";
const options = { dbPath: ":memory:", writer, reader, owner, routine: "daily-update", port: 0 };
const project = {
  itemId: "reading-room",
  title: "Reading room",
  kind: "project",
  tracked: true,
  source: "Owner's manual entry",
};
const recap = {
  itemId: project.itemId,
  captureId: "room-update-1",
  currentState: "The catalog layout is ready for review.",
  unresolved: ["Mobile spacing still needs review."],
  nextStep: "Check the mobile catalog layout.",
  source: "Owner's shareable recap from a private conversation",
};

function request(url: URL, path: string, token: string, method = "GET", body?: unknown) {
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("a manually seeded Recap is available to a fresh reader after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "throughline-recap-test-"));
  const persistent = { ...options, dbPath: join(directory, "memory.sqlite") };
  try {
    const first = await startThroughline(persistent);
    let saved;
    try {
      assert.equal((await request(first.url, "/api/overview", owner, "PUT", project)).status, 200);
      const response = await request(first.url, "/api/recaps", owner, "POST", recap);
      assert.equal(response.status, 201);
      saved = await response.json();
      assert.deepEqual(saved, { ...recap, recordedAt: saved.recordedAt });
      assert.equal(new Date(saved.recordedAt).toISOString(), saved.recordedAt);
    } finally {
      await first.close();
    }

    const second = await startThroughline(persistent);
    try {
      const latest = await request(second.url, "/api/recaps?itemId=reading-room", reader);
      assert.equal(latest.status, 200);
      assert.deepEqual(await latest.json(), saved);
      const overview = await request(second.url, "/api/overview", reader);
      const { items } = await overview.json();
      assert.deepEqual(items, [{ ...project, recordedAt: items[0].recordedAt, recap: saved }]);
    } finally {
      await second.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an owner chat can curate the overview and a fresh reader can resume work", async () => {
  const service = await startThroughline(options);
  const ownerChat = new Client({ name: "owner-chat", version: "0.1.0" });
  const freshChat = new Client({ name: "fresh-reader", version: "0.1.0" });
  const mcpUrl = new URL("/mcp", service.url);
  async function connect(client: Client, token: string) {
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
  }

  try {
    await connect(ownerChat, owner);
    await connect(freshChat, reader);
    for (const item of [
      project,
      { ...project, itemId: "daily-update", title: "Daily update", kind: "routine" },
      { ...project, itemId: "book-exchange", title: "Book exchange", kind: "possibility" },
    ]) {
      const result = await ownerChat.callTool({ name: "set_overview_item", arguments: item });
      assert.equal(result.isError, undefined);
    }
    const save = await ownerChat.callTool({ name: "save_recap", arguments: recap });
    assert.equal(save.isError, undefined);
    const overview = await freshChat.callTool({ name: "get_overview" });
    assert.equal(overview.isError, undefined);
    const { items } = overview.structuredContent as { items: { title: string }[] };
    assert.deepEqual(items.map(({ title }) => title), ["Book exchange", "Daily update", "Reading room"]);
    const resume = await freshChat.callTool({ name: "get_recap", arguments: { itemId: project.itemId } });
    assert.deepEqual(resume.structuredContent, save.structuredContent);

    const away = await ownerChat.callTool({
      name: "set_overview_item",
      arguments: { ...project, tracked: false },
    });
    assert.equal(away.isError, undefined);
    const untracked = await freshChat.callTool({ name: "get_overview" });
    const kept = untracked.structuredContent as { items: { title: string }[] };
    assert.deepEqual(kept.items.map(({ title }) => title), ["Book exchange", "Daily update"]);
    const retained = await freshChat.callTool({ name: "get_recap", arguments: { itemId: project.itemId } });
    assert.deepEqual(retained.structuredContent, resume.structuredContent);
    assert.equal((await freshChat.callTool({ name: "save_recap", arguments: recap })).isError, true);
  } finally {
    await ownerChat.close();
    await freshChat.close();
    await service.close();
  }
});

test("a routine writer cannot read Recaps and a reader cannot change the overview", async () => {
  const service = await startThroughline(options);
  try {
    assert.equal((await request(service.url, "/api/overview", writer)).status, 403);
    assert.equal((await request(service.url, "/api/recaps?itemId=reading-room", writer)).status, 403);
    assert.equal((await request(service.url, "/api/overview", reader, "PUT", project)).status, 403);
    assert.equal((await request(service.url, "/api/recaps", reader, "POST", recap)).status, 403);
    assert.equal((await request(service.url, "/api/overview", "unknown")).status, 401);
  } finally {
    await service.close();
  }
});

test("replaying an earlier capture does not make it the current Recap", async () => {
  const service = await startThroughline(options);
  try {
    await request(service.url, "/api/overview", owner, "PUT", project);
    const firstResponse = await request(service.url, "/api/recaps", owner, "POST", recap);
    assert.equal(firstResponse.status, 201);
    const first = await firstResponse.json();

    const newer = { ...recap, captureId: "room-update-2", nextStep: "Ask for a review." };
    const nextResponse = await request(service.url, "/api/recaps", owner, "POST", newer);
    assert.equal(nextResponse.status, 201);
    const next = await nextResponse.json();

    const retry = await request(service.url, "/api/recaps", owner, "POST", recap);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), first);
    const conflict = await request(service.url, "/api/recaps", owner, "POST", {
      ...recap, nextStep: "Conflicting retry",
    });
    assert.equal(conflict.status, 409);
    const latest = await request(service.url, "/api/recaps?itemId=reading-room", reader);
    assert.deepEqual(await latest.json(), next);
  } finally {
    await service.close();
  }
});

test("an owner can seed a full-length manual Recap without adding it to the overview", async () => {
  const service = await startThroughline(options);
  try {
    const standalone = {
      ...recap,
      newItem: { title: project.title, kind: project.kind },
      currentState: "界".repeat(4000),
      unresolved: Array.from({ length: 12 }, () => "未".repeat(500)),
      nextStep: "週".repeat(1000),
    };
    const saved = await request(service.url, "/api/recaps", owner, "POST", standalone);
    assert.equal(saved.status, 201);
    const { newItem, ...recapData } = standalone;
    const receipt = await saved.json();
    assert.deepEqual(receipt, { ...recapData, recordedAt: receipt.recordedAt });
    const latest = await request(service.url, "/api/recaps?itemId=reading-room", reader);
    assert.deepEqual(await latest.json(), receipt);
    assert.deepEqual(await (await request(service.url, "/api/overview", reader)).json(), { items: [] });
  } finally {
    await service.close();
  }
});

test("a project-scoped Codex grant saves attributed Recaps for a fresh chat", async () => {
  const token = "test-codex-credential-0000000000000";
  const grant = { token, itemId: project.itemId };
  const service = await startThroughline({ ...options, codexRecapWriter: grant });
  const codex = new Client({ name: "codex", version: "0.1.0" });
  const fresh = new Client({ name: "fresh-reader", version: "0.1.0" });
  const connect = (client: Client, credential: string) => client.connect(new StreamableHTTPClientTransport(
    new URL("/mcp", service.url),
    { requestInit: { headers: { authorization: `Bearer ${credential}` } } },
  ));
  try {
    assert.equal((await request(service.url, "/api/overview", owner, "PUT", project)).status, 200);
    await connect(codex, token);
    assert.deepEqual((await codex.listTools()).tools.map(({ name }) => name), ["save_recap"]);
    const { itemId, ...capture } = recap;
    for (const extra of [{ itemId: "another-project" }, { harness: "Claude" }, { newItem: { title: "Other", kind: "project" } }]) {
      assert.equal((await codex.callTool({ name: "save_recap", arguments: { ...capture, ...extra } })).isError, true);
    }
    const saved = await codex.callTool({ name: "save_recap", arguments: capture });
    assert.equal(saved.isError, undefined);
    assert.deepEqual((await codex.callTool({ name: "save_recap", arguments: capture })).structuredContent, saved.structuredContent);
    await connect(fresh, reader);
    const resume = await fresh.callTool({ name: "get_recap", arguments: { itemId } });
    assert.deepEqual(resume.structuredContent, saved.structuredContent);
    assert.equal((resume.structuredContent as { recap: { harness: string } }).recap.harness, "Codex");
    assert.equal((await request(service.url, "/api/recaps", token, "POST", recap)).status, 403);
  } finally {
    await Promise.all([codex.close(), fresh.close()]);
    await service.close();
  }
});
