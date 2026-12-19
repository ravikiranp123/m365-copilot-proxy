import type { Server } from "node:http";
import { defineNitroPlugin } from "nitropack/runtime";

const configuredServers = new WeakSet<Server>();

export default defineNitroPlugin((nitroApp) => {
  // Disable Node's default 300s total-request timeout so SSE-keepalive POST /mcp
  // tool calls can stay parked up to M365_NATIVE_MCP_TIMEOUT_MS (default 60m).
  nitroApp.hooks.hook("request", (event) => {
    const server = event.node.res.socket?.server as Server | undefined;
    if (!server || configuredServers.has(server)) return;
    configuredServers.add(server);
    server.requestTimeout = 0;
  });
});
