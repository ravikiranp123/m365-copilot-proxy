import { checkAccess, checkLegacyProxyKey, corsHeaders, corsPolicy } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "../lib/managed-runtime";

/**
 * Origin allowlist and CORS for every route (#93); the policy lives in
 * proxy-lib's access.ts so createApp() enforces the same rules.
 * Returning a value from h3 middleware ends the request there.
 */
export default defineEventHandler((event) => {
  const runtime = managedRuntime();
  const origin = getRequestHeader(event, "origin") ?? null;
  if (runtime.role !== "legacy") {
    const request = event.node.req;
    const host = request.headers.host;
    const port = request.socket.localPort;
    const peer = request.socket.remoteAddress;
    if ((peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") ||
        !port || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
        (origin !== null && origin !== `http://${host}`)) {
      setResponseStatus(event, 403);
      return { error: { message: "Managed requests require a loopback peer and matching local Host and Origin.", type: "permission_error" } };
    }
  }
  for (const [k, v] of Object.entries(corsHeaders(corsPolicy(), origin, runtime.role === "legacy"))) setResponseHeader(event, k, v);
  if (runtime.role === "worker") return;

  const pathname = getRequestURL(event).pathname;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    const sameOrigin = origin !== null && origin === getRequestURL(event).origin;
    if (runtime.role === "gateway" && origin && !sameOrigin && !corsHeaders(corsPolicy(), origin)["Access-Control-Allow-Origin"]) {
      setResponseStatus(event, 403);
      return { error: { message: "Origin is not allowed.", type: "permission_error" } };
    }
    setResponseHeader(event, "Cache-Control", "no-store");
    if (runtime.role === "gateway" && event.method === "OPTIONS") {
      setResponseStatus(event, 204);
      return "";
    }
    if (runtime.role === "gateway") return;
  }

  const originAccess = checkAccess({ origin });
  const access = originAccess.kind === "allow" && runtime.role === "legacy"
    ? checkLegacyProxyKey(event.method, pathname, getRequestHeader(event, "authorization") ?? null, getRequestHeader(event, "x-api-key") ?? null)
    : originAccess;
  if (access.kind === "deny") {
    setResponseStatus(event, access.status);
    return { error: { message: access.message, type: "invalid_request_error" } };
  }
  if (event.method === "OPTIONS") {
    setResponseStatus(event, 204);
    return "";
  }
});
