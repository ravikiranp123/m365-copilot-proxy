import type { IncomingHttpHeaders } from "node:http";
import { checkAccess, classifyMcpPath } from "@m365-copilot/proxy-lib";
import { verifyManagedWorkerRequest } from "../lib/managed-worker-transport";
import { managedRuntime } from "../lib/managed-runtime";

function denied(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(","));
  }
  return headers;
}

/** The managed worker listener is loopback-only. MCP forwarding additionally
 * requires that peer boundary and the gateway's destination profile envelope. */
export function workerMcpAccess(event: Parameters<typeof getRequestURL>[0], profile: string): Response | undefined {
  const peer = event.node.req.socket.remoteAddress;
  if ((peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") ||
      getRequestHeader(event, "origin")) {
    return denied(403, "private_mcp_required", "MCP worker callbacks require private gateway forwarding.");
  }
  const verified = verifyManagedWorkerRequest(
    { headers: requestHeaders(event.node.req.headers) }, { profile },
  );
  return verified.ok === false ? verified.response : undefined;
}

export default defineEventHandler((event) => {
  const runtime = managedRuntime();
  const path = (event.node.req.url ?? getRequestURL(event).pathname).split("?", 1)[0];
  const mcp = classifyMcpPath(path);
  if (mcp !== "none") {
    const access = checkAccess({
      method: event.method,
      pathname: path,
      origin: getRequestHeader(event, "origin") ?? null,
      authorization: getRequestHeader(event, "authorization") ?? null,
      apiKey: getRequestHeader(event, "x-api-key") ?? null,
    });
    if (access.kind === "deny") return denied(access.status, "proxy_access_denied", access.message);
    if (runtime.role === "worker") return workerMcpAccess(event, runtime.profile);
    return;
  }
  if (runtime.role === "legacy") return;
  if (event.method === "OPTIONS") return;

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

  if (event.method === "GET" && (path === "/_internal/readiness" || path === "/_internal/models" || path === "/_internal/tool-permissions")) {
    const verified = verifyManagedWorkerRequest(
      { headers: requestHeaders(event.node.req.headers) },
      { profile: runtime.profile },
    );
    if (verified.ok === false) return verified.response;
    return undefined;
  }

  const isPrepare = event.method === "POST" && path === "/_internal/prepare";
  const isToolPrepare = event.method === "POST" && path === "/_internal/tool-prepare";
  if (!isPrepare && !isToolPrepare && (event.method !== "POST" || path !== "/v1/chat/completions")) {
    return denied(404, "managed_route_unavailable", "Managed workers accept only Chat turns and private thread preparation.");
  }

  const verified = verifyManagedWorkerRequest(
    { headers: requestHeaders(event.node.req.headers) },
    { profile: runtime.profile },
  );
  if (verified.ok === false) return verified.response;
  if (isToolPrepare) {
    if (verified.threadId || verified.sessionId || verified.conversationId) return denied(400, "invalid_worker_envelope", "Tool preparation cannot borrow a foreground conversation");
  } else if (isPrepare) {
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
