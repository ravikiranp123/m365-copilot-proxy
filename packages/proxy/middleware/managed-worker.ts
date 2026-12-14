import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { verifyManagedWorkerRequest } from "../lib/managed-worker-transport";
import { managedRuntime } from "../lib/managed-runtime";

function denied(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function loopbackRequest(request: IncomingMessage): boolean {
  const peer = request.socket.remoteAddress;
  if (peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") return false;

  const port = request.socket.localPort;
  const host = request.headers.host;
  if (!port || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return false;

  const origin = request.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}

function requestHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(","));
  }
  return headers;
}

export default defineEventHandler((event) => {
  const runtime = managedRuntime();
  if (runtime.role === "legacy") return;
  if (!loopbackRequest(event.node.req)) {
    return denied(403, "managed_loopback_required", "Managed requests must originate on loopback with a matching local Host and Origin.");
  }
  if (event.method === "OPTIONS") return;

  const path = getRequestURL(event).pathname;
  if (path.startsWith("/v1/images")) {
    return denied(404, "managed_route_unavailable", "This route is not integrated with managed account routing.");
  }
  if (event.method === "GET" && path === "/health") return;
  if (runtime.role === "gateway") {
    if (path.startsWith("/admin/") || path === "/admin") return;
    if ((event.method === "GET" && path === "/v1/models") ||
        (event.method === "POST" && path === "/v1/chat/completions")) return;
    return denied(404, "managed_route_unavailable", "This route is not integrated with managed account routing.");
  }

  if (event.method === "GET" && path === "/_internal/readiness") {
    const verified = verifyManagedWorkerRequest(
      { headers: requestHeaders(event.node.req.headers) },
      { profile: runtime.profile },
    );
    if (verified.ok === false) return verified.response;
    return undefined;
  }

  const isPrepare = event.method === "POST" && path === "/_internal/prepare";
  if (!isPrepare && (event.method !== "POST" || path !== "/v1/chat/completions")) {
    return denied(404, "managed_route_unavailable", "Managed workers accept only Chat turns and private thread preparation.");
  }

  const verified = verifyManagedWorkerRequest(
    { headers: requestHeaders(event.node.req.headers) },
    { profile: runtime.profile },
  );
  if (verified.ok === false) return verified.response;
  if (isPrepare) {
    if (!verified.threadId) {
      return denied(400, "invalid_worker_envelope", "Managed worker request envelope is missing its thread identity.");
    }
    if (verified.sessionId || verified.conversationId) {
      return denied(400, "invalid_worker_envelope", "Prepare requests must not carry an upstream session descriptor.");
    }
  } else if (verified.threadId) {
    if (!verified.sessionId || !verified.conversationId) {
      return denied(400, "invalid_worker_envelope", "Chat requests require the prepared upstream session descriptor.");
    }
  } else if (verified.sessionId || verified.conversationId) {
    return denied(400, "invalid_worker_envelope", "Chat requests without a thread identity must not carry an upstream session descriptor.");
  }
  event.context.managedWorker = verified;
  return undefined;
});
