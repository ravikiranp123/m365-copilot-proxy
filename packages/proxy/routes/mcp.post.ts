import { mcpBridge } from "../server-pool";
import { loadProfileRegistry } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "../lib/managed-runtime";
import { managedThreadOwnership } from "../lib/managed-thread-state";

/**
 * Native MCP Streamable-HTTP endpoint (`POST /mcp`) for M365 Declarative Agent
 * `RemoteMCPServer` plugins (docs/hypotheses.md §69 F191).
 * Automatically mounted whenever the proxy starts.
 */
export default defineEventHandler(async (event) => {
  const req = toWebRequest(event);
  if (managedRuntime().role === "gateway") {
    const conversationId = req.headers.get("x-microsoft-ai-conversationid");
    if (!conversationId) return Response.json({ error: "MCP conversation ID required" }, { status: 400 });
    const owner = managedThreadOwnership().lookupConversation(conversationId);
    if (!owner) return Response.json({ error: "Unknown or ambiguous MCP conversation" }, { status: 404 });
    const profile = loadProfileRegistry().profiles[owner.profile];
    if (!profile?.env?.M365_NATIVE_MCP_AGENT_ID?.trim()) {
      return Response.json({ error: "Owning profile does not support native MCP" }, { status: 403 });
    }
    const agentId = req.headers.get("x-microsoft-ai-agentid");
    if (agentId && agentId !== profile.env.M365_NATIVE_MCP_AGENT_ID) {
      return Response.json({ error: "MCP agent does not match owning profile" }, { status: 403 });
    }
    try {
      return await fetch(`http://127.0.0.1:${profile.port}/mcp`, {
        method: "POST",
        headers: req.headers,
        body: req.body,
        duplex: "half",
        redirect: "error",
      } as RequestInit);
    } catch {
      return Response.json({ error: "Native-MCP profile is unreachable" }, { status: 502 });
    }
  }
  return mcpBridge.handleRequest(req);
});
