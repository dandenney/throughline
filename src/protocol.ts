import type { IncomingMessage, ServerResponse } from "node:http";
import type { ZodType } from "zod";

const MAX_BODY_BYTES = 24 * 1024;

export function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export async function readRequestBody(request: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the connection open long enough to send a 413 before closing it.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function readInput<T>(request: IncomingMessage, schema: ZodType<T>, invalidMessage: string, maxBytes: number) {
  const body = await readRequestBody(request, maxBytes);
  if (body === undefined) return { status: 413, error: "Request body is too large." } as const;
  try {
    const result = schema.safeParse(JSON.parse(body));
    if (result.success) return { status: 200, data: result.data } as const;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  return { status: 400, error: invalidMessage } as const;
}

export async function readBody<T>(request: IncomingMessage, response: ServerResponse, schema: ZodType<T>, invalidMessage: string, maxBytes = MAX_BODY_BYTES) {
  const input = await readInput(request, schema, invalidMessage, maxBytes);
  if (input.status === 200) return input.data;
  if (input.status === 413) response.setHeader("connection", "close");
  send(response, input.status, { error: input.error });
}

export function rejectMethod(response: ServerResponse, allow: string) {
  response.setHeader("allow", allow);
  send(response, 405, { error: "Method not allowed." });
}

export function toolResult<T extends Record<string, unknown>>(result: T) {
  return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
