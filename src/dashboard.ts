import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { activityRunId, isRoutineSuccess } from "./activity.ts";
import type { createActivityStore } from "./activity.ts";
import { catchUpInput } from "./catch-up.ts";
import type { createCatchUpStore } from "./catch-up.ts";
import { exerciseCorrectionInput } from "./exercise.ts";
import type { createExerciseStore } from "./exercise.ts";
import { EXERCISE_WRITE_ERRORS } from "./exercise-endpoints.ts";
import { readRequestBody, rejectMethod, send } from "./protocol.ts";
import { itemId, itemTitle, itemTitleLimit, recapInput, recapLimits } from "./recap.ts";
import type { createRecapStore } from "./recap.ts";
import type { upcomingEvents } from "./side-by-side.ts";

const projectPath = "/dashboard/projects";
const dashboardSource = "Throughline dashboard";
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

export const dashboardPaths = [dashboardPath, signInPath, signOutPath, projectPath];

type ActivityStore = ReturnType<typeof createActivityStore>;
type Activity = ReturnType<ActivityStore["list"]>["activity"][number];

type UpcomingPlans = Awaited<ReturnType<typeof upcomingEvents>>;
type CatchUp = ReturnType<typeof createCatchUpStore>;
type CatchUpReport = ReturnType<CatchUp>["report"];
type Exercises = ReturnType<typeof createExerciseStore>;
type ExerciseProgress = ReturnType<Exercises["progress"]>;
type CheckIn = ExerciseProgress["checkIns"][number];
type Recaps = ReturnType<typeof createRecapStore>;
type Project = ReturnType<Recaps["projects"]>[number];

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

function recapContent(recap: NonNullable<Project["recap"]>, time: (iso: string) => string) {
  return `<dl class="recap">
    <dt>Status</dt><dd>${escape(recap.currentState)}</dd>
    <dt>Next step</dt><dd>${escape(recap.nextStep)}</dd>
    <dt>Recorded</dt><dd>${time(recap.recordedAt)}</dd>
    <dt>Source</dt><dd>${sourceReference(recap.source)}</dd>
    ${recap.unresolved.length ? `<dt>Unresolved</dt><dd><ul>${recap.unresolved.map((text) => `<li>${escape(text)}</li>`).join("")}</ul></dd>` : ""}
  </dl>`;
}

function recapForm(project: Project) {
  return `<details>
    <summary>Save a Recap</summary>
    <form class="project-form" action="${projectPath}" method="post">
      <input type="hidden" name="itemId" value="${escape(project.itemId)}">
      <input type="hidden" name="captureId" value="${randomUUID()}">
      <label>Status <textarea name="currentState" required maxlength="${recapLimits.currentState}" rows="3"></textarea></label>
      <label>Next step <textarea name="nextStep" required maxlength="${recapLimits.nextStep}" rows="2"></textarea></label>
      <label>Unresolved (one per line) <textarea name="unresolved" rows="2"></textarea></label>
      <label>Source <input name="source" required maxlength="${recapLimits.source}"></label>
      <button name="action" value="save-recap">Save Recap</button>
    </form>
  </details>`;
}

function projectSection(
  projects: Project[],
  time: (iso: string) => string,
  related: (id: string) => string,
) {
  const selected = projects.filter(({ tracked }) => tracked);
  const putAway = projects.filter(({ tracked }) => !tracked);
  const control = (project: Project, action: string, label: string) => `
    <form action="${projectPath}" method="post">
      <input type="hidden" name="itemId" value="${escape(project.itemId)}">
      <button class="quiet-button" name="action" value="${action}">${label}</button>
    </form>`;

  return `<section class="projects" aria-labelledby="projects-title">
    <h2 id="projects-title">Projects</h2>
    <div class="project-list">
      ${selected.map((project) => `<article class="panel project" id="project-${escape(project.itemId)}">
        <h3>${escape(project.title)}</h3>
        ${project.recap ? recapContent(project.recap, time) : '<p class="project-empty">No Recap yet.</p>'}
        ${related(project.itemId)}
        ${recapForm(project)}
        ${control(project, "put-away", "Put away")}
      </article>`).join("") || '<p class="panel empty">No selected projects.</p>'}
      <details class="panel project">
        <summary>Add project</summary>
        <form class="project-form" action="${projectPath}" method="post">
          <label>Project name <input name="title" required maxlength="${itemTitleLimit}"></label>
          <button name="action" value="add">Add project</button>
        </form>
      </details>
      ${putAway.length ? `<details class="panel project">
        <summary>Put-away projects</summary>
        <ul class="put-away">${putAway.map((project) => `<li>${escape(project.title)}
          ${control(project, "restore", "Restore")}</li>`).join("")}</ul>
      </details>` : ""}
    </div>
  </section>`;
}

function exerciseSection(exercises: Exercises, time: (iso: string) => string) {
  const { window, totals, reportedCheckIns, checkIns } = exercises.progress({});
  const fields = (entry: CheckIn) => `<dl class="recap">
    <dt>Pushups</dt><dd>${entry.pushups ?? "Unreported"}</dd>
    <dt>Situps</dt><dd>${entry.situps ?? "Unreported"}</dd>
    <dt>Source</dt><dd>${sourceReference(entry.source)}</dd>
    <dt>Recorded</dt><dd>${time(entry.recordedAt)}</dd>
  </dl>`;

  return `<section class="exercise" aria-labelledby="exercise-title">
    <h2 id="exercise-title">Weekly exercise</h2>
    <div class="panel project">
      <p class="exercise-window"><time datetime="${window.startDate}">${window.startDate}</time> to
        <time datetime="${window.endDate}">${window.endDate}</time> · ${escape(window.timeZone)}</p>
      <dl class="exercise-totals">
        <div><dt>Pushups</dt><dd>${reportedCheckIns.pushups ? totals.pushups : "Unreported"}</dd></div>
        <div><dt>Situps</dt><dd>${reportedCheckIns.situps ? totals.situps : "Unreported"}</dd></div>
      </dl>
      ${checkIns.length ? `<details>
        <summary>Check-ins</summary>
        ${checkIns.map((entry) => {
          const versions = entry.supersedesVersionId ? exercises.history(entry.checkInId).versions : [];
          const previous = versions.slice(versions.findIndex(({ versionId }) => versionId === entry.versionId) + 1);
          return `<div class="exercise-check-in">
            <h3><time datetime="${entry.date}">${entry.date}</time></h3>
            ${fields(entry)}
            <details>
              <summary>Correct counts</summary>
              <form class="project-form" action="${dashboardPath}" method="post">
                <input type="hidden" name="checkInId" value="${escape(entry.checkInId)}">
                <input type="hidden" name="supersedesVersionId" value="${escape(entry.versionId)}">
                <input type="hidden" name="versionId" value="${randomUUID()}">
                <p>Leave a count blank to mark it unreported.</p>
                <label>Pushups <input type="number" name="pushups" min="0" step="1" value="${entry.pushups ?? ""}"></label>
                <label>Situps <input type="number" name="situps" min="0" step="1" value="${entry.situps ?? ""}"></label>
                <label>Source <input name="source" required maxlength="${recapLimits.source}"></label>
                <button type="submit" name="action" value="correct-exercise">Save correction</button>
              </form>
            </details>
            ${previous.length ? `<details><summary>Previous versions</summary>
              <ol>${previous.map((version) => `<li>${fields(version)}</li>`).join("")}</ol>
            </details>` : ""}
          </div>`;
        }).join("")}
      </details>` : "<p>No check-ins this week.</p>"}
    </div>
  </section>`;
}

function correctExercise(response: ServerResponse, form: URLSearchParams, exercises: Exercises) {
  const count = (name: string) => {
    const value = form.get(name);
    if (value === null) return undefined;
    return value.trim() === "" ? null : Number(value);
  };
  const input = exerciseCorrectionInput.safeParse({
    checkInId: form.get("checkInId"),
    supersedesVersionId: form.get("supersedesVersionId"),
    versionId: form.get("versionId"),
    pushups: count("pushups"),
    situps: count("situps"),
    source: form.get("source"),
  });
  const error = (status: number, message: string) => dashboardError(response, status, "Exercise correction", message, { section: "exercise-title", label: "Back to weekly exercise" });
  if (!input.success) return error(400, "Enter a source and at least one nonnegative whole count.");
  const result = exercises.correct(input.data);
  if (result.status === "created" || result.status === "replayed") {
    return redirect(response, `${dashboardPath}#exercise-title`);
  }
  const failure = EXERCISE_WRITE_ERRORS[result.status];
  return error(failure.status, failure.error);
}

function timeRenderer(timeZone: string) {
  const timestamp = new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZoneName: "short", timeZone,
  });
  return (iso: string) => `<time datetime="${escape(iso)}">${escape(timestamp.format(new Date(iso)))}</time>`;
}

function activityRun(entry: Activity, time: ReturnType<typeof timeRenderer>, additionalFields = "", controls = "") {
  const outcome = entry.outcome === "failure" ? "Failed" : "Succeeded";
  const label = entry.materialChange ? `${outcome} · Material change` : outcome;
  return `<li class="run">
    <div class="run-heading"><span class="outcome ${entry.outcome}">${label}</span>${time(entry.recordedAt)}</div>
    <p>${escape(entry.summary)}</p>
    <dl><dt>Source</dt><dd>${sourceReference(entry.source)}</dd>${additionalFields}</dl>
    ${controls}
  </li>`;
}

function successfulRunsLabel(count: number) {
  return count === 1 ? "1 successful run" : `${count} successful runs`;
}

function topbar() {
  return `<header class="topbar">
  <div class="bar-content">
    <span class="brand">Throughline</span>
    <form action="${signOutPath}" method="post"><button class="quiet-button" type="submit">Sign out</button></form>
  </div>
</header>`;
}

function catchUpPage(response: ServerResponse, report: CatchUpReport) {
  const { window, routineSuccesses, notableActivity, memoryChanges } = report;
  const time = timeRenderer(window.timeZone);
  const activity = [
    ...routineSuccesses.map(({ count, routine, runs }) => `<li class="run"><details>
      <summary>${successfulRunsLabel(count)} <span class="routine">${escape(routine)}</span></summary>
      <ul>${runs.map((run) => `<li class="run">
        <div class="run-heading"><strong>${escape(run.runId)}</strong>${time(run.recordedAt)}</div>
        <dl><dt>Source</dt><dd>${sourceReference(run.source)}</dd></dl>
      </li>`).join("")}</ul>
    </details></li>`),
    ...notableActivity.map((entry) => activityRun(entry, time, `
      <dt>Routine</dt><dd>${escape(entry.routine)}</dd><dt>Run</dt><dd>${escape(entry.runId)}</dd>
      ${entry.itemId ? `<dt>Project</dt><dd>${escape(entry.itemId)}</dd>` : ""}`)),
  ];
  const supporting = memoryChanges.map((change) => {
    const { record } = change;
    const item = (heading: string, details: string) => `<li class="run">
      <h3>${heading} · ${escape(record.itemId)}</h3>${details}
    </li>`;
    const source = () => `<dl class="recap"><dt>Recorded</dt><dd>${time(record.recordedAt)}</dd>
      <dt>Source</dt><dd>${sourceReference(record.source)}</dd></dl>`;
    switch (change.type) {
      case "recap":
        return item("Recap", recapContent(change.record, time));
      case "overview-item":
        return item("Overview item", `<p>${escape(change.record.title)} · ${escape(change.record.kind)} ·
          ${change.record.tracked ? "Selected" : "Put away"}</p>${source()}`);
      case "proposal":
        return item("Proposal", `<p>${escape(change.record.text)}</p>${source()}`);
      case "commitment":
        return item("Commitment", `<p>Adopted Proposal ${escape(change.record.proposalId)}</p>${source()}`);
    }
  });

  page(response, 200, "Catch-up", `${topbar()}
<main class="dashboard catch-up">
  <a href="${dashboardPath}">Back to dashboard</a>
  <h1>Catch-up</h1>
  <p>${escape(window.startDate)} to ${escape(window.endDate)} · ${escape(window.timeZone)}</p>
  <p class="catch-up-window">From ${time(window.from)} until ${time(window.through)}</p>
  <section aria-labelledby="catch-up-activity">
    <h2 id="catch-up-activity">Activity</h2>
    <div class="panel">${activity.length ? `<ul class="feed">${activity.join("")}</ul>` : '<p class="empty">No Activity in this window.</p>'}</div>
  </section>
  <section aria-labelledby="catch-up-supporting">
    <h2 id="catch-up-supporting">Supporting records</h2>
    <div class="panel">${supporting.length ? `<ul class="feed">${supporting.join("")}</ul>` : '<p class="empty">No supporting records changed in this window.</p>'}</div>
  </section>
</main>`);
}

function upcomingSection(plans: UpcomingPlans) {
  let content: string;
  if (plans.status === "unavailable") {
    content = '<p class="empty">Side-by-Side is unavailable.</p>';
  } else if (!plans.events.length) {
    content = '<p class="empty">No upcoming Side-by-Side plans.</p>';
  } else {
    const date = (day: string) => `<time datetime="${escape(day)}">${escape(day)}</time>`;
    const statusLabels = { tickets: "Tickets", definitely: "Definitely", maybe: "Maybe" };
    content = `<p class="panel-heading"><a href="${escape(plans.events[0].source.url)}">Open Side-by-Side Upcoming</a></p>
      <ul class="feed">${plans.events.map((event) => `<li class="run plan">
        <h3><a href="${escape(event.eventUrl ?? event.source.url)}">${escape(event.title)}</a></h3>
        <p>${date(event.startDate)}${event.endDate === event.startDate ? "" : ` to ${date(event.endDate)}`}</p>
        <p class="plan-status">${statusLabels[event.status]}</p>
      </li>`).join("")}</ul>`;
  }
  return `<section class="upcoming" aria-labelledby="upcoming-title">
    <h2 id="upcoming-title">Upcoming plans</h2>
    <div class="panel">${content}</div>
  </section>`;
}

function dashboardPage(
  response: ServerResponse,
  store: ActivityStore,
  routine: string,
  projects: Project[],
  exercises: Exercises,
  plans: UpcomingPlans,
  timeZone: string,
) {
  const time = timeRenderer(timeZone);
  const activity = store.list(routine).activity;
  const successes = activity.filter(isRoutineSuccess);
  const projectsById = new Map(projects.map((project) => [project.itemId, project]));
  const options = projects.map((project) =>
    `<option value="${escape(project.itemId)}">${escape(project.title)}${project.tracked ? "" : " (put away)"}</option>`
  ).join("");
  const run = (entry: Activity, association = true) => {
    const project = entry.itemId ? projectsById.get(entry.itemId) : undefined;
    const projectFields = association ? `<dt>Project</dt><dd>${project?.tracked
      ? `<a href="#project-${escape(project.itemId)}">${escape(project.title)}</a>`
      : escape(project?.title ?? entry.itemId ?? "Unmatched")}</dd>` : "";
    const controls = association && !entry.itemId && options ? `<form class="activity-attach" action="${projectPath}" method="post">
      <input type="hidden" name="runId" value="${escape(entry.runId)}">
      <label>Attach to project <select name="itemId" required>
        <option value="">Choose a project</option>${options}
      </select></label>
      <button class="quiet-button" name="action" value="attach">Attach</button>
    </form>` : "";
    return activityRun(entry, time, projectFields, controls);
  };
  const feed = activity.flatMap((entry) => {
    if (!isRoutineSuccess(entry)) return run(entry);
    if (entry !== successes[0]) return [];
    const label = successfulRunsLabel(successes.length);
    return `<li class="run"><details>
      <summary>${label} <span class="routine">${escape(entry.routine)}</span></summary>
      <ul>${successes.map((success) => run(success)).join("")}</ul>
    </details></li>`;
  });

  const related = (id: string) => {
    const matches = store.related(routine, id);
    return `<details class="related"><summary>Related Activity</summary>
      ${matches.length ? `<ul>${matches.map((entry) => run(entry, false)).join("")}</ul>` : "<p>No related Activity yet.</p>"}
    </details>`;
  };

  page(response, 200, "Dashboard", `${topbar()}
<main class="dashboard">
  <div class="dashboard-heading">
    <h1>Dashboard</h1>
    <form action="${dashboardPath}" method="post">
      <input type="hidden" name="requestId" value="${randomUUID()}">
      <button type="submit" name="action" value="catch-up">Catch up</button>
    </form>
  </div>
  ${projectSection(projects, time, related)}
  ${exerciseSection(exercises, time)}
  ${upcomingSection(plans)}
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

async function readForm(request: IncomingMessage, response: ServerResponse, limit: number) {
  const body = await readRequestBody(request, limit);
  if (body === undefined) {
    response.setHeader("connection", "close");
    send(response, 413, { error: "Request body is too large." });
    return;
  }
  return new URLSearchParams(body);
}

export function createDashboard({
  origin, authenticate, activity, routine, recaps, exercises, catchUp, readUpcomingPlans, timeZone, now,
}: {
  origin: string | undefined;
  authenticate: (token: string) => boolean;
  activity: ActivityStore;
  routine: string;
  recaps: Recaps;
  exercises: Exercises;
  catchUp: CatchUp;
  readUpcomingPlans: () => Promise<UpcomingPlans>;
  timeZone: string;
  now: () => Date;
}) {
  const sessions = new Map<string, number>();
  const hasActiveSession = (id: string) => (sessions.get(id) ?? -Infinity) > now().getTime();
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
      const plans = await readUpcomingPlans();
      if (!hasActiveSession(id)) return redirect(response, signInPath);
      return dashboardPage(response, activity, routine, recaps.projects(), exercises, plans, timeZone);
    }

    if (request.method !== "POST") return rejectMethod(response, path === signInPath || path === dashboardPath ? "GET, POST" : "POST");
    if (request.headers.origin !== allowedOrigin) return send(response, 403, { error: "Open Throughline to continue." });
    if (path === signOutPath) {
      sessions.delete(id);
      response.setHeader("set-cookie", cookie("", 0));
      return redirect(response, signInPath);
    }

    const ownerAction = path === projectPath || path === dashboardPath;
    if (ownerAction && !sessions.has(id)) return redirect(response, signInPath);
    const form = await readForm(request, response, path === projectPath ? 192 * 1024 : 16 * 1024);
    if (!form) return;
    if (ownerAction && !hasActiveSession(id)) return redirect(response, signInPath);
    if (path === dashboardPath) {
      const action = form.get("action");
      if (action === "correct-exercise" || action === null) return correctExercise(response, form, exercises);
      if (action === "catch-up") {
        const input = catchUpInput.safeParse({ requestId: form.get("requestId") });
        if (input.success) return catchUpPage(response, catchUp(input.data.requestId).report);
      }
      return dashboardError(response, 400, "Dashboard action", "Open the dashboard and try again.");
    }
    if (path === projectPath) {
      if (form.get("action") === "attach") {
        const run = activityRunId.safeParse(form.get("runId"));
        const project = itemId.safeParse(form.get("itemId"));
        if (!run.success || !project.success || !activity.attach(routine, run.data, project.data)) {
          return projectError(response, 409, "Could not attach this Activity. It may already have a project.");
        }
        return redirect(response, `${dashboardPath}#activity-title`);
      }
      return updateProject(response, form, recaps);
    }
    if (!authenticate(form.get("token") ?? "")) return signInPage(response, 401);
    sessions.delete(id);
    const session = randomBytes(sessionBytes).toString("hex");
    sessions.set(session, current + sessionAge * 1000);
    response.setHeader("set-cookie", cookie(session, sessionAge));
    redirect(response, dashboardPath);
  };
}

function projectError(response: ServerResponse, status: number, message: string) {
  dashboardError(response, status, "Project update", message, { section: "projects-title", label: "Back to projects" });
}

function dashboardError(
  response: ServerResponse, status: number, title: string, message: string,
  back: { section?: string; label: string } = { label: "Back to dashboard" },
) {
  page(response, status, title, `<main class="sign-in">
    <h1>${escape(title)}</h1><p class="error" role="alert">${escape(message)}</p>
    <a href="${dashboardPath}${back.section ? `#${escape(back.section)}` : ""}">${escape(back.label)}</a>
  </main>`);
}

function updateProject(response: ServerResponse, form: URLSearchParams, recaps: Recaps) {
  const action = form.get("action");
  if (action === "add") {
    const title = itemTitle.safeParse(form.get("title"));
    if (!title.success) return projectError(response, 400, `Enter a project name up to ${itemTitleLimit} characters.`);
    const slug = title.data.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 100).replace(/-$/, "");
    const suffix = createHash("sha256").update(title.data).digest("hex").slice(0, 12);
    const alternateId = slug ? `${slug.slice(0, 87).replace(/-$/, "")}-${suffix}` : `project-${suffix}`;
    const result = recaps.addProject(slug || alternateId, alternateId, title.data, dashboardSource);
    if (result === "put-away") return projectError(response, 409, "Restore this project from Put-away projects.");
    if (result === "conflict") return projectError(response, 409, "This project ID is already in use.");
  } else if (action === "save-recap") {
    const input = recapInput.safeParse({
      itemId: form.get("itemId"),
      captureId: form.get("captureId"),
      currentState: form.get("currentState"),
      nextStep: form.get("nextStep"),
      unresolved: (form.get("unresolved") ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      source: form.get("source"),
    });
    if (!input.success) {
      return projectError(response, 400, `Enter a status, next step, and source. Use up to ${recapLimits.unresolvedCount} unresolved lines of ${recapLimits.unresolvedLine} characters each.`);
    }
    if (!recaps.isProject(input.data.itemId)) return projectError(response, 404, "Project not found.");
    const result = recaps.saveRecap(input.data);
    if (result.status === "unknown-item") return projectError(response, 404, "Project not found.");
    if (result.status === "conflict") return projectError(response, 409, "This Recap form was already submitted. Open a new form to save another Recap.");
    return redirect(response, `${dashboardPath}#project-${input.data.itemId}`);
  } else if (action === "put-away" || action === "restore") {
    const id = itemId.safeParse(form.get("itemId"));
    if (!id.success || !recaps.selectProject(id.data, action === "restore", dashboardSource)) {
      return projectError(response, 404, "Project not found.");
    }
  } else {
    return projectError(response, 400, "Choose a project action.");
  }
  redirect(response, `${dashboardPath}#projects-title`);
}
