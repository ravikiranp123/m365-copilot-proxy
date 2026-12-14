import { RequestBodyError, readRequestJson } from "@m365-copilot/proxy-lib";
import { pool } from "../../server-pool";
import { managedRuntime } from "../../lib/managed-runtime";

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export default defineEventHandler(async (event) => {
  const runtime = managedRuntime();
  if (runtime.role !== "worker") return errorResponse(404, "managed_route_unavailable", "Not found.");

  const identity = event.context.managedWorker as { threadId?: string } | undefined;
  if (!identity?.threadId) {
    return errorResponse(400, "invalid_worker_envelope", "Worker prepare requires a thread identity.");
  }

  let body: unknown;
  try {
    body = await readRequestJson(event.node.req, event.node.req.headers["content-length"]);
  } catch (error) {
    const status = error instanceof RequestBodyError ? error.status : 400;
    return errorResponse(status, "invalid_request", "Worker prepare request body is invalid.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !("model" in body) || typeof body.model !== "string") {
    return errorResponse(400, "invalid_request", "Worker prepare requires a model ID.");
  }
  try {
    const descriptor = pool.prepareManagedThread(
      { threadId: identity.threadId },
      body.model,
    );
    return Response.json(descriptor);
  } catch {
    return errorResponse(503, "managed_thread_unavailable", "The worker could not prepare this managed thread.");
  }
});
