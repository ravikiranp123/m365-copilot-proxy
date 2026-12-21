import { mcpHandler } from "../../server-pool";

// The keyed MCP callback endpoint (/<key>/mcp). Microsoft's orchestrator posts
// here with the proxy key in the path (it carries no header), and cors.ts has
// already checked it (checkAccess classifies /<key>/mcp). Forward to the shared
// MCP handler. Accepts POST only, as the handler does.
export default defineEventHandler(async (event) => {
  if (event.method.toUpperCase() !== "POST") {
    setResponseStatus(event, 405);
    return { error: { message: "Method not allowed", type: "invalid_request_error" } };
  }
  if (!mcpHandler) {
    setResponseStatus(event, 404);
    return { error: { message: "Native MCP is not enabled", type: "invalid_request_error" } };
  }
  const req = toWebRequest(event);
  return mcpHandler.fetch(req);
});
