import { mcpBridge } from "../server-pool";
import { checkAccess, classifyMcpPath, loadProfileRegistry } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "../lib/managed-runtime";
import { managedThreadOwnership } from "../lib/managed-thread-state";
import { checkManagedWorkerReadiness } from "../lib/managed-readiness";
import { workerMcpAccess } from "../middleware/managed-worker";
import { MANAGED_WORKER_HEADERS } from "../lib/managed-worker-transport";
import { lookupMcpOwner, rememberMcpOwner } from "../lib/mcp-owner-cache";

/**
 * Native MCP Streamable-HTTP endpoint for M365 Declarative Agent
 * `RemoteMCPServer` plugins (docs/hypotheses.md §69 F191).
 * Automatically mounted whenever the proxy starts.
 */
export default defineEventHandler(async (event) => {
  const req = toWebRequest(event);
  const path = (event.node?.req.url ?? new URL(req.url).pathname).split("?", 1)[0];
  const access = checkAccess({
    method: req.method,
    pathname: path,
    origin: req.headers.get("origin"),
    authorization: req.headers.get("authorization"),
    apiKey: req.headers.get("x-api-key"),
  });
  if (access.kind === "deny") return Response.json({ error: access.message }, { status: access.status });
  const mcp = classifyMcpPath(path);
  if (mcp !== "bare" && mcp !== "keyed") return Response.json({ error: "Invalid MCP endpoint" }, { status: 404 });
  const runtime = managedRuntime();
  if (runtime.role === "worker") {
    const denied = workerMcpAccess(event, runtime.profile);
    if (denied) return denied;
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (req.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  if (runtime.role === "gateway") {
    const rawCid =
      req.headers.get("x-microsoft-ai-conversationid") ??
      req.headers.get("conversation-id") ??
      req.headers.get("x-conversation-id");
    const conversationId = rawCid?.trim();
    if (!conversationId || conversationId === "none" || conversationId === "undefined") {
      return Response.json({ error: "MCP conversation ID required" }, { status: 400 });
    }
    const { profiles } = loadProfileRegistry();
    const owner = managedThreadOwnership().lookupConversation(conversationId);
    const cachedProfile = !owner ? lookupMcpOwner(conversationId) : undefined;
    const cachedOwner = cachedProfile && Object.hasOwn(profiles, cachedProfile) ? cachedProfile : undefined;
    const agentId = req.headers.get("x-microsoft-ai-agentid");
    const candidates = (owner || cachedOwner) ? [] : Object.entries(profiles).filter(([, { env }]) => {
      const configured = env?.M365_NATIVE_MCP_AGENT_ID?.trim();
      return configured && (!agentId || agentId === configured);
    });
    const readiness = await Promise.all(candidates.map(([profile, { port }]) =>
      checkManagedWorkerReadiness({ profile, port }),
    ));
    const readyCandidates = candidates.filter((_, index) => {
      const state = readiness[index];
      return state.status === "ready" && !state.stale;
    });
    // Ordinary OMP conversations are registered in the destination worker's
    // bridge, not in the managed-thread store. Ask ready workers using a
    // side-effect-free discovery request; never broadcast the actual tools/call.
    let owningCandidates = readyCandidates;
    if (!owner && !cachedOwner && readyCandidates.length > 1) {
      const ownership = await Promise.all(readyCandidates.map(async ([name, candidate]) => {
        const headers = new Headers(req.headers);
        for (const header of Object.values(MANAGED_WORKER_HEADERS)) headers.delete(header);
        headers.set(MANAGED_WORKER_HEADERS.profile, name);
        headers.delete("authorization");
        headers.delete("x-api-key");
        headers.delete("origin");
        headers.delete("host");
        // This request has a new JSON body. Incoming transport framing belongs
        // to the original callback and must not be reused.
        headers.delete("content-length");
        headers.delete("transfer-encoding");
        headers.delete("content-encoding");
        try {
          const response = await fetch(`http://127.0.0.1:${candidate.port}${path}`, {
            method: "POST", headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: "ownership", method: "server/discover", params: {} }),
            signal: AbortSignal.timeout(5000), redirect: "error",
          });
          await response.body?.cancel();
          return response.ok && response.headers.get("x-m365-mcp-owner") === "true";
        } catch {
          return false;
        }
      }));
      owningCandidates = readyCandidates.filter((_, index) => ownership[index]);
    }
    if (!owner && !cachedOwner && owningCandidates.length !== 1) {
      return Response.json({ error: "Unknown or ambiguous MCP conversation" }, { status: 404 });
    }
    const profileName = owner ? owner.profile : cachedOwner ?? owningCandidates[0][0];
    const profile = profiles[profileName];
    if (!profile?.env?.M365_NATIVE_MCP_AGENT_ID?.trim()) {
      return Response.json({ error: "Owning profile does not support native MCP" }, { status: 403 });
    }
    if (agentId && agentId !== profile.env.M365_NATIVE_MCP_AGENT_ID.trim()) {
      return Response.json({ error: "MCP agent does not match owning profile" }, { status: 403 });
    }
    if (!owner && !cachedOwner) rememberMcpOwner(conversationId, profileName);
    const headers = new Headers(req.headers);
    for (const name of Object.values(MANAGED_WORKER_HEADERS)) headers.delete(name);
    headers.set(MANAGED_WORKER_HEADERS.profile, profileName);
    headers.delete("authorization");
    headers.delete("x-api-key");
    headers.delete("origin");
    headers.delete("host");
    headers.delete("connection");
    headers.delete("transfer-encoding");
    headers.set("x-microsoft-ai-conversationid", conversationId);
    try {
      return await fetch(`http://127.0.0.1:${profile.port}${path}`, {
        method: "POST",
        headers,
        body: req.body,
        signal: req.signal,
        duplex: "half",
        redirect: "error",
      } as RequestInit);
    } catch {
      return Response.json({ error: "Native-MCP profile is unreachable" }, { status: 502 });
    }
  }
  const response = await mcpBridge.handleRequest(req);
  if (runtime.role === "worker") {
    response.headers.set("x-m365-mcp-owner", String(mcpBridge.ownsConversation(req.headers.get("x-microsoft-ai-conversationid") ?? "")));
  }
  return response;
});
