import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkInId, checkInInput, exerciseCorrectionInput, exerciseWindowInput } from "./exercise.ts";
import type { createExerciseStore } from "./exercise.ts";
import { readBody, rejectMethod, send, toolError, toolResult } from "./protocol.ts";

export const exercisePaths = ["/api/exercises", "/api/exercises/check-ins", "/api/exercises/corrections"];

export const EXERCISE_WRITE_ERRORS = {
  conflict: { status: 409, error: "A different entry already uses this check-in or version ID." },
  "unknown-version": { status: 404, error: "The check-in version to correct was not found." },
  "missing-count": { status: 400, error: "Leave at least one exercise count reported." },
  stale: { status: 409, error: "Read the current check-in before correcting it." },
} as const;
const WINDOW_ERROR = "Provide both dates in chronological order.";
const NOT_FOUND = "No exercise check-in uses that ID.";
const COUNT_ERROR = "Provide a source and at least one nonnegative whole count.";
const CORRECTION_ERROR = "Provide the check-in ID, the version to correct, a changed count, and a source.";

type ExerciseStore = ReturnType<typeof createExerciseStore>;
type WriteResult = ReturnType<ExerciseStore["log"]> | ReturnType<ExerciseStore["correct"]>;

function respondToWrite(response: ServerResponse, result: WriteResult) {
  if (result.status === "created" || result.status === "replayed") {
    return send(response, result.status === "created" ? 201 : 200, result.checkIn);
  }
  const failure = EXERCISE_WRITE_ERRORS[result.status];
  return send(response, failure.status, { error: failure.error });
}

function exerciseToolResult(result: WriteResult) {
  if (result.status === "created" || result.status === "replayed") return toolResult({ checkIn: result.checkIn });
  return toolError(EXERCISE_WRITE_ERRORS[result.status].error);
}

export function createExerciseEndpoints(exercises: ExerciseStore) {
  function readExercise(request: IncomingMessage, response: ServerResponse, url: URL, canRead: boolean) {
    if (request.method !== "GET") {
      return rejectMethod(response, url.pathname === "/api/exercises" ? "GET" : "GET, POST");
    }
    if (!canRead) return send(response, 403, { error: "A reader or owner credential is required." });

    if (url.pathname === "/api/exercises") {
      const dates = exerciseWindowInput.safeParse({
        startDate: url.searchParams.get("startDate") ?? undefined,
        endDate: url.searchParams.get("endDate") ?? undefined,
      });
      if (!dates.success) return send(response, 400, { error: WINDOW_ERROR });
      return send(response, 200, exercises.progress(dates.data));
    }

    const parsed = checkInId.safeParse(url.searchParams.get("checkInId"));
    if (!parsed.success) return send(response, 400, { error: "Provide a checkInId." });
    const history = exercises.history(parsed.data);
    return history.versions.length ? send(response, 200, history) : send(response, 404, { error: NOT_FOUND });
  }

  return {
    async handle(request: IncomingMessage, response: ServerResponse, url: URL, canRead: boolean, isOwner: boolean) {
      if (url.pathname === "/api/exercises" || (url.pathname === "/api/exercises/check-ins" && request.method !== "POST")) {
        return readExercise(request, response, url, canRead);
      }
      if (request.method !== "POST") return rejectMethod(response, "POST");
      if (!isOwner) return send(response, 403, { error: "Logging or correcting exercise requires owner credentials." });

      if (url.pathname === "/api/exercises/corrections") {
        const input = await readBody(request, response, exerciseCorrectionInput, CORRECTION_ERROR);
        if (input) respondToWrite(response, exercises.correct(input));
      } else {
        const input = await readBody(request, response, checkInInput, COUNT_ERROR);
        if (input) respondToWrite(response, exercises.log(input));
      }
    },

    register(mcp: McpServer, isOwner: boolean) {
      mcp.registerTool("get_exercise_progress", {
        description: "Read separate pushup and situp totals with sourced check-ins. Omit both dates for this Monday–Sunday week in the owner's time zone, or give an inclusive date range. If reportedCheckIns is zero for an exercise, say no count was recorded for it.",
        inputSchema: exerciseWindowInput,
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, (input) => toolResult(exercises.progress(input)));
      mcp.registerTool("get_exercise_history", {
        description: "Inspect an exercise check-in's current and previous versions, counts, sources, and recording times. Use the checkInId from get_exercise_progress.",
        inputSchema: { checkInId },
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, (input) => {
        const result = exercises.history(input.checkInId);
        return result.versions.length ? toolResult(result) : toolError(NOT_FOUND);
      });

      if (!isOwner) return;
      mcp.registerTool("log_exercise", {
        description: "Record pushups, situps, or both when the owner asks to log them. Omit date for today in the owner's time zone. Omit counts the owner did not report and include the source. Use a new ID per check-in and reuse it only on retries.",
        inputSchema: checkInInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      }, (input) => exerciseToolResult(exercises.log(input)));
      mcp.registerTool("correct_exercise", {
        description: "At the owner's request, correct a current exercise check-in. Use its checkInId and versionId as supersedesVersionId. Include only the changed counts and the owner-provided source. Use null to mark a previously reported count as unreported.",
        inputSchema: exerciseCorrectionInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      }, (input) => exerciseToolResult(exercises.correct(input)));
    },
  };
}
