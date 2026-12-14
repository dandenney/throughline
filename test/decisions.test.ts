import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";

const writer = "test-writer-credential-000000000000";
const reader = "test-reader-credential-000000000000";
const owner = "test-owner-credential-0000000000000";
const proposer = "test-proposal-writer-token-00000000";
const item = {
  itemId: "reading-room",
  title: "Reading Room",
  kind: "project",
  tracked: true,
  source: "Owner's manual entry",
};
const options = {
  dbPath: ":memory:", writer, reader, owner, routine: "daily-update", port: 0,
  proposalWriter: { token: proposer, itemId: item.itemId },
};
const proposal = {
  itemId: item.itemId,
  proposalId: "add-book-exchange",
  text: "Try a book exchange alongside the catalog.",
  source: "Brainstorm recap",
};

function request(url: URL, path: string, token: string, method = "GET", body?: unknown) {
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("a scoped agent can propose an idea and only the owner can adopt it", async () => {
  const service = await startThroughline(options);
  try {
    for (const seed of [item, { ...item, itemId: "another-item" }]) {
      assert.equal((await request(service.url, "/api/overview", owner, "PUT", seed)).status, 200);
    }
    assert.equal((await request(service.url, "/api/proposals", proposer, "POST", { ...proposal, itemId: "another-item" })).status, 403);
    const response = await request(service.url, "/api/proposals", proposer, "POST", proposal);
    assert.equal(response.status, 201);
    const saved = await response.json();
    assert.deepEqual(saved, { ...proposal, recordedAt: saved.recordedAt });

    const query = "/api/proposals?itemId=reading-room";
    assert.equal((await request(service.url, query, proposer)).status, 403);
    assert.deepEqual(await (await request(service.url, query, reader)).json(), {
      proposals: [saved], commitments: [],
    });

    const adoption = { itemId: proposal.itemId, proposalId: proposal.proposalId, source: "Owner explicitly adopted the idea" };
    for (const agent of [proposer, writer, reader]) {
      assert.equal((await request(service.url, "/api/commitments", agent, "POST", adoption)).status, 403);
    }
    const committed = await request(service.url, "/api/commitments", owner, "POST", adoption);
    assert.equal(committed.status, 201);
    const commitment = await committed.json();
    assert.deepEqual(commitment, { ...adoption, recordedAt: commitment.recordedAt });
    const retry = await request(service.url, "/api/commitments", owner, "POST", adoption);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), commitment);
    const conflict = await request(service.url, "/api/commitments", owner, "POST", {
      ...adoption, source: "Conflicting owner source",
    });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await (await request(service.url, query, reader)).json(), {
      proposals: [saved], commitments: [commitment],
    });
  } finally {
    await service.close();
  }
});

function connect(url: URL, token: string, name: string) {
  const client = new Client({ name, version: "0.1.0" });
  return client.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })).then(() => client);
}

test("an agent chat proposes while an owner chat can adopt and a fresh chat can inspect", async () => {
  const service = await startThroughline(options);
  const clients: Client[] = [];
  try {
    await request(service.url, "/api/overview", owner, "PUT", item);
    const agent = await connect(service.url, proposer, "proposal-agent");
    clients.push(agent);
    const tools = await agent.listTools();
    assert.deepEqual(tools.tools.map(({ name }) => name), ["save_proposal"]);
    const result = await agent.callTool({
      name: "save_proposal",
      arguments: { proposalId: proposal.proposalId, text: proposal.text, source: proposal.source },
    });
    assert.equal(result.isError, undefined);
    const adoption = { itemId: proposal.itemId, proposalId: proposal.proposalId, source: "Owner confirmed in chat" };
    assert.equal((await agent.callTool({ name: "adopt_proposal", arguments: adoption })).isError, true);

    const ownerChat = await connect(service.url, owner, "owner-chat");
    clients.push(ownerChat);
    const decision = await ownerChat.callTool({ name: "adopt_proposal", arguments: adoption });
    assert.equal(decision.isError, undefined);

    const fresh = await connect(service.url, reader, "fresh-reader");
    clients.push(fresh);
    const actual = await fresh.callTool({ name: "get_proposals", arguments: { itemId: item.itemId } });
    const { proposals, commitments } = actual.structuredContent as {
      proposals: { source: string; recordedAt: string }[];
      commitments: { source: string; recordedAt: string }[];
    };
    assert.deepEqual(proposals, [{ ...proposal, recordedAt: proposals[0].recordedAt }]);
    assert.deepEqual(commitments, [{ ...adoption, recordedAt: commitments[0].recordedAt }]);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
  }
});

test("an owner correction changes the current Recap and lets a fresh reader inspect the original", async () => {
  const service = await startThroughline(options);
  const clients: Client[] = [];
  try {
    await request(service.url, "/api/overview", owner, "PUT", item);
    const original = {
      itemId: item.itemId,
      captureId: "first",
      currentState: "Ready for review",
      unresolved: [],
      nextStep: "Send the catalog for review",
      source: "Initial work recap",
    };
    const seed = await request(service.url, "/api/recaps", owner, "POST", original);
    assert.equal(seed.status, 201);
    const earlier = await seed.json();
    const correction = {
      itemId: item.itemId,
      captureId: "mobile-correction",
      supersedesCaptureId: original.captureId,
      changes: { currentState: "Still needs mobile work", unresolved: ["Mobile spacing"] },
      source: "Owner correction in chat",
    };
    for (const token of [writer, proposer, reader]) {
      const denied = await request(service.url, "/api/recaps/corrections", token, "POST", correction);
      assert.equal(denied.status, 403);
    }
    const ownerChat = await connect(service.url, owner, "correcting-owner");
    clients.push(ownerChat);
    const tool = await ownerChat.callTool({ name: "correct_recap", arguments: correction });
    assert.equal(tool.isError, undefined);

    const fresh = await connect(service.url, reader, "fresh-reader");
    clients.push(fresh);
    const current = await fresh.callTool({ name: "get_recap", arguments: { itemId: item.itemId } });
    const { recap } = current.structuredContent as { recap: { recordedAt: string } };
    assert.deepEqual(recap, {
      ...original, ...correction.changes, captureId: correction.captureId,
      supersedesCaptureId: original.captureId, source: correction.source, recordedAt: recap.recordedAt,
    });

    const inspected = await fresh.callTool({
      name: "get_recap", arguments: { itemId: item.itemId, captureId: original.captureId },
    });
    assert.deepEqual(inspected.structuredContent, { recap: earlier });
    const previous = await request(service.url, "/api/recaps?itemId=reading-room&captureId=first", reader);
    assert.deepEqual(await previous.json(), earlier);

    const retry = await request(service.url, "/api/recaps/corrections", owner, "POST", correction);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), recap);
    const stale = await request(service.url, "/api/recaps/corrections", owner, "POST", {
      ...correction, captureId: "stale-correction",
    });
    assert.equal(stale.status, 409);
    const overview = await request(service.url, "/api/overview", reader);
    assert.deepEqual((await overview.json()).items[0].recap, recap);

    const newer = await request(service.url, "/api/recaps", owner, "POST", {
      ...original, captureId: "later", currentState: "Mobile layout reviewed", source: "Later owner recap",
    });
    assert.equal(newer.status, 201);
    const history = await fresh.callTool({ name: "get_recap_history", arguments: { itemId: item.itemId } });
    const index = history.structuredContent as { captures: { captureId: string; supersedesCaptureId?: string }[] };
    assert.deepEqual(index.captures.map((entry) => entry.captureId), ["later", correction.captureId, original.captureId]);
    assert.equal(index.captures[1].supersedesCaptureId, original.captureId);
    const earlierPage = await request(service.url, "/api/recaps/history?itemId=reading-room&beforeCaptureId=mobile-correction", reader);
    assert.equal(earlierPage.status, 200);
    assert.deepEqual((await earlierPage.json()).captures.map((entry: { captureId: string }) => entry.captureId), [original.captureId]);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
  }
});
