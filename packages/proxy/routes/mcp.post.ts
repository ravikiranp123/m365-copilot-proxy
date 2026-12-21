import { mcpHandler } from "../server-pool";

// The MCP callback endpoint Microsoft's orchestrator posts to on the keyless
// setup (bare /mcp). The cors.ts middleware has already authenticated the path
// (checkAccess classifies /mcp); here we forward to the shared MCP handler.
export default defineEventHandler(async (event) => {
  if (!mcpHandler) {
    setResponseStatus(event, 404);
    return { error: { message: "Native MCP is not enabled", type: "invalid_request_error" } };
  }
  const req = toWebRequest(event);
  return mcpHandler.fetch(req);
});
