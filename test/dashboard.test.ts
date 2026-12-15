import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startThroughline } from "../src/server.ts";

const writer = "test-dashboard-writer-credential-0000";
const reader = "test-dashboard-reader-credential-0000";
const owner = "test-dashboard-owner-credential-00000";

test("only the owner can sign in and inspect Hermes Activity from a browser", async (t) => {
  let now = new Date("2026-12-14T08:00:00Z");
  const service = await startThroughline({
    dbPath: ":memory:", port: 0, writer, reader, owner,
    routine: "hermes-daily-backup", now: () => now,
  });
  t.after(() => service.close());
  const browser = (path: string, init?: RequestInit) => fetch(new URL(path, service.url), {
    ...init, redirect: "manual",
  });
  const signIn = (token: string, origin = service.url.origin) => browser("/dashboard/sign-in", {
    method: "POST", headers: { origin }, body: new URLSearchParams({ token }),
  });
  const record = async (runId: string, outcome: "success" | "failure", materialChange = false) => {
    const response = await browser("/api/activity", {
      method: "POST", headers: { authorization: `Bearer ${writer}` },
      body: JSON.stringify({
        routine: "hermes-daily-backup", runId, outcome, materialChange,
        summary: `<check> ${runId}`, source: `${runId}.zip`,
      }),
    });
    assert.equal(response.status, 201);
  };

  assert.equal((await browser("/dashboard")).status, 303);
  assert.equal((await browser("/dashboard/sign-in")).status, 200);
  for (const token of [reader, writer]) {
    const denied = await signIn(token);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.has("set-cookie"), false);
  }
  assert.equal((await signIn(owner, "https://other.example")).status, 403);
  const signedIn = await signIn(owner);
  assert.equal(signedIn.status, 303);
  const setCookie = signedIn.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(setCookie, new RegExp(owner));
  const cookie = setCookie.split(";")[0];
  const headers = { cookie };
  assert.equal((await browser("/api/activity", { headers })).status, 401);
  const empty = await (await browser("/dashboard", { headers })).text();
  for (const harness of ["Hermes", "Devin", "Codex", "Claude"]) assert.match(empty, new RegExp(harness));
  assert.equal([...empty.matchAll(/No updates yet/g)].length, 4);

  await record("first-success", "success");
  await record("second-success", "success");
  await record("failed-run", "failure");
  await record("material-change", "success", true);
  const dashboard = await browser("/dashboard", { headers });
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.headers.get("cache-control"), "no-store");
  const html = await dashboard.text();
  assert.match(html, /<details>[\s\S]*2 successful runs[\s\S]*second-success\.zip[\s\S]*first-success\.zip[\s\S]*<\/details>/);
  assert.match(html, /Failed[\s\S]*failed-run\.zip/);
  assert.match(html, /Succeeded · Material change<\/span>[\s\S]*?material-change\.zip/);
  assert.match(html, /datetime="2026-12-14T08:00:00.000Z"/);
  assert.match(html, /&lt;check&gt;/);
  assert.doesNotMatch(html, /<check>/);
  assert.equal([...html.matchAll(/No updates yet/g)].length, 3);

  const signedOut = await browser("/dashboard/sign-out", {
    method: "POST", headers: { ...headers, origin: service.url.origin },
  });
  assert.equal(signedOut.status, 303);
  assert.match(signedOut.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal((await browser("/dashboard", { headers })).status, 303);
  const secondCookie = (await signIn(owner)).headers.get("set-cookie")?.split(";")[0] ?? "";
  now = new Date("2026-12-15T08:00:00Z");
  assert.equal((await browser("/dashboard", { headers: { cookie: secondCookie } })).status, 303);
});

test("the remote dashboard requires its configured HTTPS origin and issues a Secure session", async (t) => {
  const origin = "https://throughline.example";
  const service = await startThroughline({
    dbPath: ":memory:", port: 0, writer, reader, owner,
    routine: "hermes-daily-backup", dashboardOrigin: origin,
  });
  t.after(() => service.close());
  const signIn = new URL("/dashboard/sign-in", service.url);
  const post = (host: string, requestOrigin: string) => new Promise<{
    status: number | undefined; cookie: string;
  }>((resolve, reject) => {
    const req = request(signIn, { method: "POST", headers: { host, origin: requestOrigin } }, (response) => {
      response.resume();
      resolve({ status: response.statusCode, cookie: response.headers["set-cookie"]?.[0] ?? "" });
    });
    req.on("error", reject);
    req.end(new URLSearchParams({ token: owner }).toString());
  });
  assert.equal((await post(service.url.host, origin)).status, 404);
  assert.equal((await post("throughline.example", "http://throughline.example")).status, 403);
  const accepted = await post("throughline.example", origin);
  assert.equal(accepted.status, 303);
  assert.match(accepted.cookie, /; Secure$/);
  const remoteDashboard = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(new URL("/dashboard", service.url), {
      headers: { host: "throughline.example", cookie: accepted.cookie.split(";")[0] },
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(remoteDashboard, 200);
});

test("the owner can add and put away a project with no Recap, then restore it", async (t) => {
  const { view, post } = await dashboardBrowser(t);
  assert.match(await view(), /No selected projects/);
  assert.equal((await post({ action: "add", title: "Reading Room" }, "")).status, 303);
  assert.equal((await post({ action: "add", title: "Reading Room" }, undefined, "https://other.example")).status, 403);
  assert.equal((await post({ action: "add", title: "Reading Room" })).status, 303);
  assert.match(await view(), /Reading Room[\s\S]*No Recap yet/);
  assert.equal((await post({ action: "add", title: "Reading-Room" })).status, 303);
  assert.match(await view(), /<h3>Reading-Room<\/h3>/);
  assert.equal((await post({ action: "put-away", itemId: "reading-room" })).status, 303);
  assert.match(await view(), /Put-away projects[\s\S]*Reading Room[\s\S]*Restore/);
  assert.equal((await post({ action: "restore", itemId: "reading-room" })).status, 303);
  assert.match(await view(), /Reading Room[\s\S]*No Recap yet/);
});

async function dashboardBrowser(t: import("node:test").TestContext, {
  path = "/dashboard/projects", timeZone = "UTC", now = () => new Date("2026-12-14T08:00:00Z"),
  proposalWriter,
}: {
  path?: string; timeZone?: string; now?: () => Date; proposalWriter?: { token: string; itemId: string };
} = {}) {
  const service = await startThroughline({
    dbPath: ":memory:", port: 0, writer, reader, owner, routine: "daily-update",
    timeZone, now, proposalWriter,
  });
  t.after(() => service.close());
  const signIn = await fetch(new URL("/dashboard/sign-in", service.url), {
    method: "POST", headers: { origin: service.url.origin },
    body: new URLSearchParams({ token: owner }), redirect: "manual",
  });
  const session = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  return {
    url: service.url,
    async view() {
      const response = await fetch(new URL("/dashboard", service.url), { headers: { cookie: session } });
      assert.equal(response.status, 200);
      return response.text();
    },
    post(fields: Record<string, string> | URLSearchParams, cookie = session, origin = service.url.origin) {
      return fetch(new URL(path, service.url), {
        method: "POST", headers: { cookie, origin },
        body: new URLSearchParams(fields), redirect: "manual",
      });
    },
  };
}

test("a browser Recap becomes the current project handoff in a fresh chat", async (t) => {
  const { url, view, post } = await dashboardBrowser(t);
  await post({ action: "add", title: "Field notes" });
  const captureId = (await view()).match(/name="captureId" value="([^"]+)"/)?.[1];
  assert.ok(captureId);
  assert.equal((await post({
    action: "save-recap", itemId: "field-notes", captureId,
    currentState: "The <draft> is ready.", nextStep: "Send for review.",
    unresolved: "Map labels\nPhoto credits", source: "https://example.com/notes",
  })).status, 303);
  const html = await view();
  assert.match(html, /The &lt;draft&gt; is ready\./);
  assert.match(html, /Send for review\./);
  assert.match(html, /datetime="2026-12-14T08:00:00.000Z"/);
  assert.match(html, /href="https:\/\/example\.com\/notes"/);

  const chat = new Client({ name: "fresh-project-chat", version: "0.1.0" });
  try {
    await chat.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const result = await chat.callTool({ name: "get_recap", arguments: { itemId: "field-notes" } });
    assert.deepEqual(result.structuredContent, { recap: {
      itemId: "field-notes", captureId, currentState: "The <draft> is ready.",
      nextStep: "Send for review.", unresolved: ["Map labels", "Photo credits"],
      source: "https://example.com/notes", recordedAt: "2026-12-14T08:00:00.000Z",
    } });
  } finally {
    await chat.close();
  }
});

test("Activity can point to a put-away project or be attached later by the owner", async (t) => {
  const { url, view, post } = await dashboardBrowser(t);
  const record = (runId: string, summary: string, itemId?: string) => fetch(new URL("/api/activity", url), {
    method: "POST", headers: { authorization: `Bearer ${writer}` },
    body: JSON.stringify({ routine: "daily-update", runId, summary, source: "Run log", outcome: "failure", itemId }),
  });
  await post({ action: "add", title: "Field notes" });
  await post({ action: "put-away", itemId: "field-notes" });
  assert.equal((await record("known", "Linked capture", "field-notes")).status, 201);
  assert.equal((await record("unknown", "Unmatched capture", "unknown-project")).status, 201);
  let html = await view();
  assert.match(html, /Put-away projects[\s\S]*Field notes[\s\S]*Restore/);
  assert.match(html, /Linked capture[\s\S]*Field notes/);
  assert.match(html, /Unmatched capture[\s\S]*Attach/);
  assert.equal((await post({ action: "attach", runId: "unknown", itemId: "field-notes" })).status, 303);
  assert.equal((await record("unknown", "Unmatched capture", "unknown-project")).status, 200);
  html = await view();
  assert.match(html, /No selected projects/);
  assert.match(html, /Unmatched capture[\s\S]*Field notes/);
  assert.doesNotMatch(html, /<button[^>]*>Attach<\/button>/);
  await post({ action: "restore", itemId: "field-notes" });
  html = await view();
  assert.match(html, /Related Activity[\s\S]*Unmatched capture[\s\S]*Linked capture[\s\S]*Recent Activity/);
});

test("the owner reviews and corrects weekly exercise check-ins shared with chat", async (t) => {
  const { url, view, post } = await dashboardBrowser(t, {
    path: "/dashboard",
    timeZone: "America/Los_Angeles", now: () => new Date("2026-12-14T02:00:00Z"),
  });
  const log = (body: object) => fetch(new URL("/api/exercises/check-ins", url), {
    method: "POST", headers: { authorization: `Bearer ${owner}` }, body: JSON.stringify(body),
  });
  assert.match(await view(), /No check-ins this week/);
  for (const checkIn of [
    { checkInId: "push", date: "2026-12-13", pushups: 10, source: "https://example.com/sunday" },
    { checkInId: "sit", date: "2026-12-07", situps: 0, source: "Monday journal" },
    { checkInId: "future", date: "2026-12-14", pushups: 90, source: "Future exercise" },
  ]) assert.equal((await log(checkIn)).status, 201);

  let html = await view();
  assert.match(html, /2026-12-07[\s\S]*2026-12-13[\s\S]*America\/Los_Angeles/);
  assert.match(html, /<dt>Pushups<\/dt><dd>10<\/dd>/);
  assert.match(html, /<dt>Situps<\/dt><dd>0<\/dd>/);
  assert.match(html, /<dt>Situps<\/dt><dd>Unreported<\/dd>/);
  assert.match(html, /href="https:\/\/example\.com\/sunday"/);
  assert.doesNotMatch(html, /Future exercise/);
  const versionId = html.match(/name="versionId" value="([^"]+)"/)?.[1];
  assert.ok(versionId);
  const correction = {
    action: "correct-exercise", checkInId: "push", versionId, supersedesVersionId: "initial", pushups: "17", situps: "",
    source: "Recounted from log",
  };
  assert.equal((await post(correction, "")).headers.get("location"), "/dashboard/sign-in");
  assert.equal((await post(correction, undefined, "https://other.example")).status, 403);
  assert.equal((await post({ ...correction, pushups: "-1" })).status, 400);
  assert.equal((await post(correction)).status, 303);
  const { action, ...earlierForm } = correction;
  assert.equal((await post(earlierForm)).status, 303);
  assert.equal((await post({ ...correction, versionId: "stale" })).status, 409);
  html = await view();
  assert.match(html, /<dt>Pushups<\/dt><dd>17<\/dd>/);
  assert.match(html, /Recounted from log[\s\S]*Previous versions[\s\S]*<dt>Pushups<\/dt><dd>10<\/dd>[\s\S]*https:\/\/example\.com\/sunday/);

  const chat = new Client({ name: "fresh-exercise-chat", version: "0.1.0" });
  try {
    await chat.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const progress = await chat.callTool({ name: "get_exercise_progress" });
    assert.deepEqual((progress.structuredContent as { totals: object }).totals, { pushups: 17, situps: 0 });
    const history = await chat.callTool({ name: "get_exercise_history", arguments: { checkInId: "push" } });
    const { versions } = history.structuredContent as { versions: { pushups: number; situps: number | null }[] };
    assert.deepEqual(versions.map(({ pushups, situps }) => [pushups, situps]), [[17, null], [10, null]]);
  } finally {
    await chat.close();
  }
});

test("explicit dashboard and chat Catch-ups share a cutoff across ordinary reads and captures", async (t) => {
  const browserCutoff = "2026-12-14T02:00:00.000Z";
  const chatCutoff = "2026-12-14T04:00:00.000Z";
  let now = new Date("2026-12-13T22:00:00Z");
  const { url, view, post } = await dashboardBrowser(t, {
    path: "/dashboard", timeZone: "America/Los_Angeles", now: () => now,
  });
  async function write(path: string, token: string, body: object, method = "POST") {
    const response = await fetch(new URL(path, url), {
      method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, `Write to ${path} returned ${response.status}`);
  }
  const run = (runId: string, outcome = "success", materialChange = false) => write("/api/activity", writer, {
    routine: "daily-update", runId, outcome, materialChange, summary: runId, source: `https://example.com/${runId}`,
  });
  const requestFrom = (html: string) => {
    assert.match(html, /<button[^>]*value="catch-up"[^>]*>Catch up<\/button>/);
    const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1];
    assert.ok(requestId);
    return { action: "catch-up", requestId };
  };

  await write("/api/overview", owner, {
    itemId: "field-notes", kind: "project", title: "Field notes", tracked: true, source: "Project notebook",
  }, "PUT");
  await view();
  await run("routine-one");
  await run("routine-two");
  await run("failed-backup", "failure");
  await run("changed-backup", "success", true);
  await write("/api/recaps", owner, {
    itemId: "field-notes", captureId: "field-notes-1", currentState: "Draft ready", nextStep: "Send to review",
    unresolved: [], source: "https://example.com/recap-note",
  });

  await write("/api/proposals", owner, {
    itemId: "field-notes", proposalId: "share-notes", text: "Share the field notes", source: "Planning notes",
  });
  await write("/api/commitments", owner, {
    itemId: "field-notes", proposalId: "share-notes", source: "Owner approval",
  });

  now = new Date(browserCutoff);
  const firstRequest = requestFrom(await view());
  assert.equal((await post(firstRequest, "")).headers.get("location"), "/dashboard/sign-in");
  assert.equal((await post(firstRequest, undefined, "https://other.example")).status, 403);
  assert.equal((await post({ action: "catch-up" })).status, 400);
  const firstResponse = await post(firstRequest);
  assert.equal(firstResponse.status, 200);
  const report = await firstResponse.text();
  assert.match(report, /2026-12-06[\s\S]*2026-12-13[\s\S]*America\/Los_Angeles/);
  assert.match(report, /<summary>2 successful runs[\s\S]*routine-one/);
  assert.match(report, /Failed<\/span>[\s\S]*failed-backup/);
  assert.match(report, /Succeeded · Material change<\/span>[\s\S]*changed-backup/);
  assert.match(report, /Supporting records[\s\S]*Send to review[\s\S]*href="https:\/\/example\.com\/recap-note"/);
  assert.match(report, /Overview item · field-notes[\s\S]*Project notebook/);
  assert.match(report, /Proposal · field-notes[\s\S]*Share the field notes[\s\S]*Planning notes/);
  assert.match(report, /Commitment · field-notes[\s\S]*Adopted Proposal share-notes[\s\S]*Owner approval/);

  const chat = new Client({ name: "catch-up-continuity", version: "0.1.0" });
  try {
    await chat.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    now = new Date("2026-12-14T03:00:00Z");
    await run("browser-to-chat");
    await view();
    await chat.callTool({ name: "get_overview" });
    await chat.callTool({ name: "get_recap", arguments: { itemId: "field-notes" } });
    now = new Date(chatCutoff);
    const next = await chat.callTool({ name: "catch_up", arguments: {} });
    const { window, routineSuccesses } = next.structuredContent as {
      window: { from: string; through: string }; routineSuccesses: { runs: { runId: string }[] }[];
    };
    assert.equal(window.from, browserCutoff);
    assert.equal(window.through, chatCutoff);
    assert.deepEqual(routineSuccesses.flatMap(({ runs }) => runs.map(({ runId }) => runId)), ["browser-to-chat"]);

    await run("chat-to-browser", "failure");
    now = new Date("2026-12-14T05:00:00Z");
    assert.equal(await (await post(firstRequest)).text(), report);
    const last = await (await post(requestFrom(await view()))).text();
    assert.match(last, new RegExp(`datetime="${chatCutoff}"`));
    assert.match(last, /chat-to-browser/);
    assert.doesNotMatch(last, /browser-to-chat|failed-backup|recap-note/);
  } finally {
    await chat.close();
  }
});

test("the dashboard owner explicitly adopts a scoped Proposal and chat sees the Commitment", async (t) => {
  const proposer = "test-dashboard-proposer-credential-0000";
  const itemId = "field-notes";
  const { url, view, post } = await dashboardBrowser(t, {
    path: "/dashboard", proposalWriter: { token: proposer, itemId },
  });
  const write = (path: string, token: string, body: object, method = "POST") => fetch(new URL(path, url), {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  assert.equal((await write("/api/overview", owner, {
    itemId, title: "Field notes", kind: "possibility", tracked: false, source: "Notebook",
  }, "PUT")).status, 200);
  const proposal = { itemId, proposalId: "share-notes", text: "Share <field notes>", source: "https://example.com/proposal" };
  assert.equal((await write("/api/proposals", proposer, proposal)).status, 201);
  const suggested = await view();
  assert.match(suggested, /Pending Proposals[\s\S]*Field notes[\s\S]*Share &lt;field notes&gt;[\s\S]*href="https:\/\/example\.com\/proposal"/);
  assert.match(suggested, /value="adopt-proposal">Adopt as Commitment<\/button>/);

  const adoption = { itemId, proposalId: proposal.proposalId, source: "Owner approval in dashboard" };
  assert.equal((await write("/api/commitments", proposer, adoption)).status, 403);
  assert.equal((await post({ action: "adopt-proposal", ...adoption }, `throughline_dashboard=${proposer}`)).headers.get("location"), "/dashboard/sign-in");
  assert.equal((await post({ action: "adopt-proposal", ...adoption, source: "" })).status, 400);
  assert.equal((await post({ action: "adopt-proposal", ...adoption })).status, 303);
  assert.equal((await post({ action: "adopt-proposal", ...adoption })).status, 303);
  const adopted = await view();
  assert.match(adopted, /No pending Proposals/);
  assert.match(adopted, /Commitments[\s\S]*Share &lt;field notes&gt;[\s\S]*Owner approval in dashboard/);
  assert.doesNotMatch(adopted, /value="adopt-proposal"/);

  const chat = new Client({ name: "fresh-decision-chat", version: "0.1.0" });
  try {
    await chat.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const result = await chat.callTool({ name: "get_proposals", arguments: { itemId } });
    assert.deepEqual((result.structuredContent as { commitments: unknown[] }).commitments, [{
      ...adoption, recordedAt: "2026-12-14T08:00:00.000Z",
    }]);
  } finally {
    await chat.close();
  }
});

test("the dashboard corrects a Recap and keeps the previous value and its provenance inspectable", async (t) => {
  let now = new Date("2026-12-14T08:00:00Z");
  const { url, view, post } = await dashboardBrowser(t, { path: "/dashboard", now: () => now });
  const write = (path: string, token: string, body: object, method = "POST") => fetch(new URL(path, url), {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const itemId = "field-notes";
  const oldRecap = {
    itemId, captureId: "original", currentState: "Draft ready", nextStep: "Send draft",
    unresolved: ["Check map\r\nConfirm labels", "Old owner"], source: "https://example.com/original",
  };
  assert.equal((await write("/api/overview", owner, {
    itemId, title: "Field notes", kind: "project", tracked: true, source: "Notebook",
  }, "PUT")).status, 200);
  assert.equal((await write("/api/recaps", owner, oldRecap)).status, 201);
  now = new Date("2026-12-14T09:00:00Z");
  const html = await view();
  const form = html.match(/<summary>Correct Recap<\/summary>([\s\S]*?)<\/form>/)?.[1];
  assert.ok(form);
  const captureId = form.match(/name="captureId" value="([^"]+)"/)?.[1];
  assert.ok(captureId);
  assert.match(form, /name="supersedesCaptureId" value="original"/);
  const correction = {
    action: "correct-recap", itemId, captureId, supersedesCaptureId: oldRecap.captureId,
    currentState: "Draft approved", nextStep: oldRecap.nextStep,
    source: "https://example.com/correction",
  };
  assert.equal((await write("/api/recaps/corrections", writer, {
    itemId, captureId, supersedesCaptureId: oldRecap.captureId,
    changes: { currentState: correction.currentState }, source: correction.source,
  })).status, 403);
  assert.equal((await post(correction, "")).headers.get("location"), "/dashboard/sign-in");
  assert.equal((await post(correction, undefined, "https://other.example")).status, 403);
  assert.equal((await post({ ...correction, currentState: oldRecap.currentState })).status, 400);
  const fields = new URLSearchParams(correction);
  fields.append("unresolvedItem", "Check map\r\nConfirm labels");
  fields.append("unresolvedItem", "New owner");
  assert.equal((await post(fields)).status, 303);
  assert.equal((await post(fields)).status, 303);
  assert.equal((await post({ ...correction, captureId: "stale" })).status, 409);
  const corrected = await view();
  assert.match(corrected, /Draft approved[\s\S]*2026-12-14T09:00:00\.000Z[\s\S]*href="https:\/\/example\.com\/correction"/);
  assert.match(corrected, /value="recap-history">Previous Recaps<\/button>/);
  const historical = await post({ action: "recap-history", itemId, beforeCaptureId: captureId });
  assert.equal(historical.status, 200);
  assert.match(await historical.text(), /Previous Recaps[\s\S]*Draft ready[\s\S]*2026-12-14T08:00:00\.000Z[\s\S]*href="https:\/\/example\.com\/original"/);

  const chat = new Client({ name: "fresh-correction-chat", version: "0.1.0" });
  try {
    await chat.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${reader}` } },
    }));
    const latest = await chat.callTool({ name: "get_recap", arguments: { itemId } });
    assert.deepEqual(latest.structuredContent, { recap: {
      ...oldRecap, captureId, supersedesCaptureId: "original", currentState: "Draft approved",
      unresolved: ["Check map\r\nConfirm labels", "New owner"],
      source: correction.source, recordedAt: "2026-12-14T09:00:00.000Z",
    } });
    const previous = await chat.callTool({ name: "get_recap", arguments: { itemId, captureId: "original" } });
    assert.deepEqual(previous.structuredContent, { recap: { ...oldRecap, recordedAt: "2026-12-14T08:00:00.000Z" } });
    assert.equal((await write("/api/recaps", owner, { ...oldRecap, captureId: "new-handoff" })).status, 201);
    const earlier = await (await post({ action: "recap-history", itemId, beforeCaptureId: "new-handoff" })).text();
    assert.match(earlier, /Draft approved[\s\S]*Draft ready/);
  } finally {
    await chat.close();
  }
});

test("a scoped Devin identity records linked and unmatched task outcomes in the owner dashboard", async (t) => {
  const devinWriter = "test-devin-writer-credential-000000";
  const service = await startThroughline({
    dbPath: ":memory:", port: 0, writer, reader, owner, devinWriter, devinIngressPort: 0, routine: "hermes-daily-backup",
  });
  const client = new Client({ name: "devin-task", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await service.close();
  });
  assert.ok(service.devinIngressUrl);
  for (const path of ["/dashboard", "/api/overview", "/mcp?other=true"]) {
    assert.equal((await fetch(new URL(path, service.devinIngressUrl), {
      method: path.startsWith("/mcp") ? "POST" : "GET", headers: { authorization: `Bearer ${devinWriter}` },
    })).status, 404);
  }
  for (const authorization of [`Bearer ${reader}`, `Bearer ${owner}`, `Bearer ${writer}`, ""]) {
    assert.equal((await fetch(new URL("/mcp", service.devinIngressUrl), {
      method: "POST", headers: { authorization },
    })).status, 401);
  }
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.devinIngressUrl), {
    requestInit: { headers: { authorization: `Bearer ${devinWriter}` } },
  }));
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ["record_devin_outcome"]);

  const browser = (path: string, init: RequestInit) => fetch(new URL(path, service.url), { ...init, redirect: "manual" });
  assert.equal((await browser("/api/overview", {
    method: "PUT", headers: { authorization: `Bearer ${owner}` },
    body: JSON.stringify({ itemId: "site", title: "Site", kind: "project", tracked: true, source: "Owner" }),
  })).status, 200);
  const capture = {
    runId: "session-1", outcome: "blocked", itemId: "site", summary: "Waiting on configuration.",
    nextAction: "Add the deploy configuration.", source: "https://app.devin.ai/sessions/session-1",
  };
  const record = (args: typeof capture) => client.callTool({ name: "record_devin_outcome", arguments: args });
  assert.equal((await record({ ...capture, nextAction: "" })).isError, true);
  assert.equal((await record({ ...capture, source: "https://example.com" })).isError, true);
  const first = await record(capture);
  assert.equal(first.isError, undefined);
  assert.deepEqual((await record(capture)).structuredContent, first.structuredContent);
  assert.equal((await record({ ...capture, summary: "Conflicting history" })).isError, true);
  assert.equal((await record({ ...capture, runId: "session-2", outcome: "succeeded", itemId: "missing", summary: "Shipped the draft." })).isError, undefined);
  const signIn = await browser("/dashboard/sign-in", {
    method: "POST", headers: { origin: service.url.origin }, body: new URLSearchParams({ token: owner }),
  });
  const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  const html = await (await browser("/dashboard", { headers: { cookie } })).text();
  assert.match(html, /Related Activity[\s\S]*?Waiting on configuration\./);
  assert.match(html, /<dt>Devin<\/dt>[\s\S]*?<dt>Harness<\/dt><dd>Devin<\/dd>/);
  assert.match(html, /<dt>Next action<\/dt><dd>Add the deploy configuration\.<\/dd>/);
  assert.match(html, /href="https:\/\/app\.devin\.ai\/sessions\/session-1"/);
  assert.match(html, /Shipped the draft\.[\s\S]*?<dt>Project<\/dt><dd>Unmatched<\/dd>/);
  const attached = await browser("/dashboard/projects", {
    method: "POST", headers: { origin: service.url.origin, cookie },
    body: new URLSearchParams({ action: "attach", harness: "devin", runId: "session-2", itemId: "site" }),
  });
  assert.equal(attached.status, 303);
  const withAttachment = await (await browser("/dashboard", { headers: { cookie } })).text();
  assert.match(withAttachment, /Related Activity[\s\S]*?Shipped the draft\.[\s\S]*?<\/details>/);
});

test("Claude can capture a sourced session outcome and leave a Proposal for the owner", async (t) => {
  const claudeWriter = "test-claude-writer-credential-000000";
  const recordedAt = "2026-12-15T18:00:00.000Z";
  const service = await startThroughline({
    dbPath: ":memory:", port: 0, writer, reader, owner, claudeWriter, routine: "hermes-daily-backup",
    now: () => new Date(recordedAt),
  });
  const client = new Client({ name: "claude-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await service.close();
  });
  const browser = (path: string, init: RequestInit) => fetch(new URL(path, service.url), { ...init, redirect: "manual" });
  assert.equal((await browser("/api/overview", {
    method: "PUT", headers: { authorization: `Bearer ${owner}` },
    body: JSON.stringify({ itemId: "site", title: "Site", kind: "project", tracked: true, source: "Owner" }),
  })).status, 200);
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
    requestInit: { headers: { authorization: `Bearer ${claudeWriter}` } },
  }));
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name).sort(), ["record_claude_outcome", "save_proposal"]);
  assert.equal((await client.callTool({ name: "adopt_proposal" })).isError, true);
  assert.equal((await browser("/api/overview", {
    headers: { authorization: `Bearer ${claudeWriter}` },
  })).status, 403);

  const source = "https://claude.ai/share/example";
  const capture = { runId: "session-1", outcome: "blocked", itemId: "site", summary: "Waiting on the design review.", source };
  const record = (args: Record<string, unknown>) => client.callTool({ name: "record_claude_outcome", arguments: args });
  assert.equal((await record({ ...capture, source: "file:///private/transcript" })).isError, true);
  const saved = await record(capture);
  assert.equal(saved.isError, undefined);
  assert.deepEqual((await record(capture)).structuredContent, saved.structuredContent);
  assert.equal((await record({ ...capture, summary: "Changed capture" })).isError, true);
  assert.equal((await record({
    runId: "session-2", outcome: "concluded", summary: "Reviewed the release notes.", source,
  })).isError, undefined);

  const propose = (itemId: string) => client.callTool({
    name: "save_proposal", arguments: { itemId, proposalId: "review", text: "Schedule a design review.", source },
  });
  assert.equal((await propose("missing")).isError, true);
  const proposal = await propose("site");
  assert.equal(proposal.isError, undefined);
  assert.deepEqual((await propose("site")).structuredContent, proposal.structuredContent);

  const signIn = await browser("/dashboard/sign-in", {
    method: "POST", headers: { origin: service.url.origin }, body: new URLSearchParams({ token: owner }),
  });
  const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  const html = await (await browser("/dashboard", { headers: { cookie } })).text();
  assert.match(html, /Related Activity[\s\S]*?Waiting on the design review\./);
  assert.match(html, /<dt>Claude<\/dt>[\s\S]*?Concluded[\s\S]*?<dt>Harness<\/dt><dd>Claude<\/dd>/);
  assert.match(html, /Reviewed the release notes\.[\s\S]*?<dt>Project<\/dt><dd>Unmatched<\/dd>/);
  assert.match(html, /Blocked[\s\S]*?<time datetime="2026-12-15T18:00:00\.000Z">[\s\S]*?href="https:\/\/claude\.ai\/share\/example"/);
  assert.match(html, /Schedule a design review\.[\s\S]*?Adopt as Commitment/);

  const attachment = await browser("/dashboard/projects", {
    method: "POST", headers: { origin: service.url.origin, cookie },
    body: new URLSearchParams({ action: "attach", harness: "claude", runId: "session-2", itemId: "site" }),
  });
  assert.equal(attachment.status, 303);
  const updated = await (await browser("/dashboard", { headers: { cookie } })).text();
  assert.match(updated, /Related Activity[\s\S]*?Reviewed the release notes\.[\s\S]*?<\/details>/);
});
