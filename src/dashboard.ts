import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isRoutineSuccess } from "./activity.ts";
import type { createActivityStore } from "./activity.ts";
import { readRequestBody, rejectMethod, send } from "./protocol.ts";

const dashboardPath = "/dashboard";
const signInPath = "/dashboard/sign-in";
const signOutPath = "/dashboard/sign-out";
const sessionAge = 8 * 60 * 60;
const cookieName = "throughline_dashboard";
const sessionBytes = 32;
const sessionCookie = new RegExp(`(?:^|;\\s*)${cookieName}=([a-f0-9]{${sessionBytes * 2}})(?:;|$)`);
const styles = readFileSync(new URL("./dashboard.css", import.meta.url), "utf8");
const styleHash = createHash("sha256").update(styles).digest("base64");
const escapes: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
};

export const dashboardPaths = [dashboardPath, signInPath, signOutPath];

type Activity = ReturnType<ReturnType<typeof createActivityStore>["list"]>["activity"][number];

export function dashboardOrigin(value: string | undefined) {
  if (value === undefined) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.origin !== value) {
    throw new Error("THROUGHLINE_DASHBOARD_ORIGIN must be an HTTPS origin with no trailing slash.");
  }
  return url.origin;
}

function escape(value: string) {
  return value.replace(/[&<>"']/g, (character) => escapes[character]);
}

function page(response: ServerResponse, status: number, title: string, body: string) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
  });
  response.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Throughline</title>
<style>${styles}</style>
</head>
<body>${body}</body>
</html>`);
}

function redirect(response: ServerResponse, path: string) {
  response.writeHead(303, { location: path, "cache-control": "no-store" }).end();
}

function signInPage(response: ServerResponse, status = 200) {
  page(response, status, "Sign in", `
<main class="sign-in">
  <p class="brand">Throughline</p>
  <h1>Sign in</h1>
  ${status === 401 ? '<p class="error" role="alert">Enter the Throughline owner token.</p>' : ""}
  <form action="${signInPath}" method="post">
    <label for="token">Owner token</label>
    <input type="password" id="token" name="token" required maxlength="8192">
    <button type="submit">Sign in</button>
  </form>
</main>`);
}

function sourceReference(source: string) {
  const url = URL.parse(source);
  const label = escape(source);
  if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
    return `<a href="${escape(url.href)}">${label}</a>`;
  }
  return label;
}

function dashboardPage(
  response: ServerResponse,
  activity: Activity[],
  timeZone: string,
) {
  const timestamp = new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZoneName: "short", timeZone,
  });
  const time = (iso: string) => `<time datetime="${escape(iso)}">${escape(timestamp.format(new Date(iso)))}</time>`;
  const successes = activity.filter(isRoutineSuccess);
  const run = (entry: Activity) => {
    const label = entry.outcome === "failure" ? "Failed" : entry.materialChange ? "Material change" : "Succeeded";
    return `<li class="run">
      <div class="run-heading"><span class="outcome ${entry.outcome}">${label}</span>${time(entry.recordedAt)}</div>
      <p>${escape(entry.summary)}</p>
      <dl><dt>Source</dt><dd>${sourceReference(entry.source)}</dd></dl>
    </li>`;
  };
  const feed = activity.flatMap((entry) => {
    if (!isRoutineSuccess(entry)) return run(entry);
    if (entry !== successes[0]) return [];
    const label = successes.length === 1 ? "1 successful run" : `${successes.length} successful runs`;
    return `<li class="run"><details>
      <summary>${label} <span class="routine">${escape(entry.routine)}</span></summary>
      <ul>${successes.map(run).join("")}</ul>
    </details></li>`;
  });

  page(response, 200, "Dashboard", `
<header class="topbar">
  <div class="bar-content">
    <span class="brand">Throughline</span>
    <form action="${signOutPath}" method="post"><button class="quiet-button" type="submit">Sign out</button></form>
  </div>
</header>
<main class="dashboard">
  <h1>Dashboard</h1>
  <div class="dashboard-grid">
    <section aria-labelledby="activity-title">
      <h2 id="activity-title">Recent Activity</h2>
      <div class="panel">
        <header class="panel-heading"><h3>Hermes</h3></header>
        ${feed.length ? `<ul class="feed">${feed.join("")}</ul>` : '<p class="empty">No Activity has been recorded.</p>'}
      </div>
    </section>
    <section aria-labelledby="harness-title">
      <h2 id="harness-title">Harnesses</h2>
      <dl class="panel harnesses">
        <div><dt>Hermes</dt><dd>${activity.length ? time(activity[0].recordedAt) : "No updates yet"}</dd></div>
        <div><dt>Devin</dt><dd>No updates yet</dd></div>
        <div><dt>Codex</dt><dd>No updates yet</dd></div>
        <div><dt>Claude</dt><dd>No updates yet</dd></div>
      </dl>
    </section>
  </div>
</main>`);
}

async function readToken(request: IncomingMessage, response: ServerResponse) {
  const body = await readRequestBody(request, 16 * 1024);
  if (body === undefined) {
    response.setHeader("connection", "close");
    send(response, 413, { error: "Request body is too large." });
    return;
  }
  return new URLSearchParams(body).get("token") ?? "";
}

export function createDashboard({
  origin, authenticate, activity, timeZone, now,
}: {
  origin: string | undefined;
  authenticate: (token: string) => boolean;
  activity: () => Activity[];
  timeZone: string;
  now: () => Date;
}) {
  const sessions = new Map<string, number>();
  const cookie = (id: string, maxAge: number) =>
    `${cookieName}=${id}; Path=/dashboard; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${origin ? "; Secure" : ""}`;

  return async (request: IncomingMessage, response: ServerResponse, path: string) => {
    const allowedOrigin = origin ?? `http://127.0.0.1:${request.socket.localPort}`;
    if (request.headers.host !== new URL(allowedOrigin).host) {
      return send(response, 404, { error: "Unknown endpoint." });
    }

    const id = request.headers.cookie?.match(sessionCookie)?.[1] ?? "";
    const current = now().getTime();
    for (const [session, expires] of sessions) {
      if (expires <= current) sessions.delete(session);
    }

    if (request.method === "GET") {
      if (path === signInPath) return signInPage(response);
      if (path !== dashboardPath) return rejectMethod(response, "POST");
      if (!sessions.has(id)) return redirect(response, signInPath);
      return dashboardPage(response, activity(), timeZone);
    }

    if (path === dashboardPath) return rejectMethod(response, "GET");
    if (request.method !== "POST") return rejectMethod(response, path === signInPath ? "GET, POST" : "POST");
    if (request.headers.origin !== allowedOrigin) return send(response, 403, { error: "Open Throughline to continue." });
    if (path === signOutPath) {
      sessions.delete(id);
      response.setHeader("set-cookie", cookie("", 0));
      return redirect(response, signInPath);
    }

    const token = await readToken(request, response);
    if (token === undefined) return;
    if (!authenticate(token)) return signInPage(response, 401);
    sessions.delete(id);
    const session = randomBytes(sessionBytes).toString("hex");
    sessions.set(session, current + sessionAge * 1000);
    response.setHeader("set-cookie", cookie(session, sessionAge));
    redirect(response, dashboardPath);
  };
}
