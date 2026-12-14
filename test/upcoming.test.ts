import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";
import { createSideBySideFeed } from "../src/side-by-side.ts";

const writer = "upcoming-writer-token-0000000000000";
const reader = "upcoming-reader-token-0000000000000";
const options = {
  dbPath: ":memory:", writer, reader, routine: "daily-update", port: 0,
  now: () => new Date("2026-12-14T03:00:00.000Z"), timeZone: "America/Chicago",
};
const upcomingUrl = "https://side-by-side.example.com/upcoming";
const fixtures = [
  {
    id: "possible-round", title: "Possible golf round", startDate: "2026-12-20",
    endDate: "2026-12-20", status: "maybe", url: null,
  },
  {
    id: "art-fair", title: "Winter art fair", startDate: "2026-12-12",
    endDate: "2026-12-13", status: "tickets", url: "https://events.example.com/winter-art-fair",
  },
  {
    id: "old-event", title: "Past event", startDate: "2026-12-11",
    endDate: "2026-12-12", status: "definitely", url: null,
  },
  {
    id: "breakfast", title: "  ", startDate: "2026-12-14",
    endDate: "2026-12-14", status: "definitely", url: "javascript:alert(1)",
  },
];

test("a fresh chat reads Side-by-Side plans over the authenticated feed", async (t) => {
  const apiUrl = "https://side-by-side.example.com/api/upcoming";
  const apiToken = "side-by-side-feed-test-token";
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== new URL(apiUrl).origin) return originalFetch(input, init);
    if (url.href !== apiUrl + "?from=2026-12-13") return new Response(null, { status: 400 });
    if (new Headers(init?.headers).get("Authorization") !== "Bearer " + apiToken) {
      return new Response(null, { status: 401 });
    }
    return Response.json([fixtures[1], fixtures[0]]);
  });
  const service = await startThroughline({
    ...options, sideBySide: createSideBySideFeed(apiUrl, apiToken, upcomingUrl),
  });
  const fresh = new Client({ name: "fresh-reader", version: "0.1.0" });
  try {
    await fresh.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const result = await fresh.callTool({ name: "get_upcoming", arguments: {} });
    assert.deepEqual(result.structuredContent, {
      today: "2026-12-13",
      timeZone: "America/Chicago",
      sideBySide: {
        status: "available",
        events: [
          {
            id: "art-fair", title: "Winter art fair", startDate: "2026-12-12", endDate: "2026-12-13",
            status: "tickets", eventUrl: "https://events.example.com/winter-art-fair",
            source: { name: "Side-by-Side", url: upcomingUrl },
          },
          {
            id: "possible-round", title: "Possible golf round", startDate: "2026-12-20", endDate: "2026-12-20",
            status: "maybe", eventUrl: null, source: { name: "Side-by-Side", url: upcomingUrl },
          },
        ],
      },
      recentActivity: [],
    });
  } finally {
    await fresh.close();
    await service.close();
  }
});

function request(url: URL, token: string, method = "GET", path = "/api/upcoming", body?: unknown) {
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("an authorized reader gets ongoing and future plans alongside recent Activity", async () => {
  const service = await startThroughline({
    ...options,
    sideBySide: { upcomingUrl, async readUpcoming(today: string) {
      assert.equal(today, "2026-12-13");
      return fixtures;
    } },
  });
  const fresh = new Client({ name: "fresh-reader", version: "0.1.0" });
  try {
    const response = await request(service.url, writer, "POST", "/api/activity", {
      routine: "daily-update", runId: "1", outcome: "success", source: "Hermes test run", summary: "Daily update complete",
    });
    assert.equal(response.status, 201);
    const recent = await response.json();
    assert.equal((await request(service.url, writer)).status, 403);
    assert.equal((await request(service.url, "unauthorized")).status, 401);
    assert.equal((await request(service.url, reader, "POST")).status, 405);
    const allowed = await request(service.url, reader);
    assert.equal(allowed.status, 200);
    const view = await allowed.json();
    assert.deepEqual(view, {
      today: "2026-12-13",
      timeZone: "America/Chicago",
      sideBySide: {
        status: "available",
        events: [
          {
            id: "art-fair", title: "Winter art fair", startDate: "2026-12-12", endDate: "2026-12-13",
            status: "tickets", eventUrl: "https://events.example.com/winter-art-fair", source: { name: "Side-by-Side", url: upcomingUrl },
          },
          {
            id: "breakfast", title: "Untitled", startDate: "2026-12-14", endDate: "2026-12-14",
            status: "definitely", eventUrl: null, source: { name: "Side-by-Side", url: upcomingUrl },
          },
          {
            id: "possible-round", title: "Possible golf round", startDate: "2026-12-20", endDate: "2026-12-20",
            status: "maybe", eventUrl: null, source: { name: "Side-by-Side", url: upcomingUrl },
          },
        ],
      },
      recentActivity: [{ ...recent, localDate: "2026-12-13" }],
    });
    await fresh.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const fromChat = await fresh.callTool({ name: "get_upcoming", arguments: {} });
    assert.deepEqual(fromChat.structuredContent, view);
  } finally {
    await fresh.close();
    await service.close();
  }
});

test("a fresh chat can distinguish an empty upcoming list from an unavailable source", async () => {
  let available = true;
  let requests = 0;
  const service = await startThroughline({
    ...options,
    sideBySide: {
      upcomingUrl,
      async readUpcoming() {
        requests += 1;
        if (!available) throw new Error("private fixture connection details");
        return [];
      },
    },
  });
  const fresh = new Client({ name: "fresh-reader", version: "0.1.0" });
  try {
    await fresh.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const empty = await fresh.callTool({ name: "get_upcoming", arguments: {} });
    assert.deepEqual(empty.structuredContent, {
      today: "2026-12-13", timeZone: "America/Chicago",
      sideBySide: { status: "available", events: [] }, recentActivity: [],
    });
    await request(service.url, writer, "POST", "/api/activity", {
      routine: "daily-update", runId: "2", outcome: "success", source: "Hermes test run", summary: "Daily update complete",
    });
    available = false;
    const outage = await fresh.callTool({ name: "get_upcoming", arguments: {} });
    assert.match(JSON.stringify(outage.structuredContent), /Hermes test run/);
    assert.match(JSON.stringify(outage.structuredContent), /source-error/);
    assert.doesNotMatch(JSON.stringify(outage), /private fixture/);
    assert.equal(requests, 2);
    const api = await request(service.url, reader);
    assert.deepEqual(await api.json(), outage.structuredContent);
  } finally {
    await fresh.close();
    await service.close();
  }
});

test("an unconfigured Side-by-Side connection reports unavailable", async () => {
  const service = await startThroughline(options);
  try {
    const response = await request(service.url, reader);
    assert.deepEqual((await response.json()).sideBySide, {
      status: "unavailable", reason: "not-configured",
    });
  } finally {
    await service.close();
  }
});

test("the owner dashboard shows Side-by-Side plans, an empty feed, and an unavailable source", async (t) => {
  const owner = "upcoming-owner-token-00000000000000";
  let state: "events" | "empty" | "unavailable" = "events";
  let requests = 0;
  const service = await startThroughline({
    ...options, owner,
    sideBySide: {
      upcomingUrl,
      async readUpcoming(today) {
        requests += 1;
        assert.equal(today, "2026-12-13");
        if (state === "unavailable") throw new Error("private fixture connection details");
        return state === "empty" ? [] : fixtures;
      },
    },
  });
  t.after(() => service.close());

  const dashboard = new URL("/dashboard", service.url);
  assert.equal((await fetch(dashboard, { redirect: "manual" })).status, 303);
  assert.equal(requests, 0);
  const signIn = await fetch(new URL("/dashboard/sign-in", service.url), {
    method: "POST", headers: { origin: service.url.origin },
    body: new URLSearchParams({ token: owner }), redirect: "manual",
  });
  const cookie = signIn.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const view = async () => {
    const response = await fetch(dashboard, { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.text();
  };

  const plans = await view();
  assert.match(plans, /href="https:\/\/events\.example\.com\/winter-art-fair">Winter art fair<\/a>/);
  assert.match(plans, /datetime="2026-12-12">2026-12-12<\/time> to <time datetime="2026-12-13">2026-12-13<\/time>/);
  assert.match(plans, /Tickets/);
  assert.match(plans, /href="https:\/\/side-by-side\.example\.com\/upcoming">Possible golf round<\/a>[\s\S]*datetime="2026-12-20">2026-12-20<\/time>[\s\S]*Maybe/);
  assert.match(plans, /Definitely/);
  assert.match(plans, /href="https:\/\/side-by-side\.example\.com\/upcoming">Open Side-by-Side Upcoming/);
  assert.doesNotMatch(plans, /Past event|javascript:alert/);

  state = "empty";
  const empty = await view();
  assert.match(empty, /No upcoming Side-by-Side plans/);
  assert.doesNotMatch(empty, /Side-by-Side is unavailable/);

  state = "unavailable";
  const unavailable = await view();
  assert.match(unavailable, /Side-by-Side is unavailable/);
  assert.match(unavailable, /Recent Activity/);
  assert.doesNotMatch(unavailable, /No upcoming Side-by-Side plans|private fixture/);
  assert.equal(requests, 3);
});
