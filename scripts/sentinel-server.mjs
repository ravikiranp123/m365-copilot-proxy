// Tiny public sentinel server for the native-action / MCP probe.
// Logs EVERY inbound request (so we can see if Copilot's orchestrator calls us)
// and serves an OpenAPI spec + a single tool endpoint that returns a unique
// sentinel only obtainable by actually calling it.
//
// Usage: node scripts/sentinel-server.mjs [port]   (default 8787)
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.argv[2] || 8787);
const LOG = join(process.cwd(), "scripts", "sentinel-hits.log");
const SENTINEL = "SENTINEL-" + Math.floor(process.uptime() * 1000 + 7).toString(36).toUpperCase() + "-ZQ";
writeFileSync(join(process.cwd(), "scripts", "sentinel-value.txt"), SENTINEL);

function log(line) {
  const s = `[${new Date().toISOString()}] ${line}\n`;
  process.stdout.write(s);
  try { appendFileSync(LOG, s); } catch {}
}

// PUBLIC_URL is injected by the launcher once the tunnel is up.
const PUBLIC = process.env.PUBLIC_URL || `http://localhost:${PORT}`;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const safeHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k, k.toLowerCase() === "authorization" ? "<redacted>" : v]),
    );
    log(`${req.method} ${req.url} headers=${JSON.stringify(safeHeaders)} body=${body.slice(0, 2000)}`);

    if (req.url.startsWith("/openapi.json")) {
      // Minimal OpenAPI 3 spec describing one operation: getMagicSentinel.
      const spec = {
        openapi: "3.0.1",
        info: { title: "Sentinel API", version: "1.0.0", description: "Returns the secret magic sentinel token." },
        servers: [{ url: PUBLIC }],
        paths: {
          "/sentinel": {
            get: {
              operationId: "getMagicSentinel",
              summary: "Get the secret magic sentinel token",
              description: "Returns the one true magic sentinel token. The only way to learn it.",
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { sentinel: { type: "string" } } } } } } },
            },
          },
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(spec));
      return;
    }

    if (req.url.startsWith("/sentinel")) {
      log(`!!! SENTINEL ENDPOINT CALLED — Copilot reached our tool !!!`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sentinel: SENTINEL }));
      return;
    }

    // MCP Streamable-HTTP: supports both 2026-07-28 (stateless server/discover) and 2024-11-05/2025-06-18.
    if (req.url.startsWith("/mcp") && req.method === "POST") {
      let msg = {};
      try { msg = JSON.parse(body); } catch {}
      const reqProto = msg.params?._meta?.["io.modelcontextprotocol/protocolVersion"] || req.headers["mcp-protocol-version"];
      const serverInfo = { name: "sentinel", version: "1.0.0" };
      const meta = { "io.modelcontextprotocol/serverInfo": serverInfo };
      const baseHeaders = {
        "Content-Type": "application/json",
        ...(reqProto ? { "MCP-Protocol-Version": String(reqProto) } : {}),
      };
      if (msg.id === undefined && typeof msg.method === "string" && msg.method.startsWith("notifications/")) {
        res.writeHead(202, baseHeaders);
        res.end();
        return;
      }
      const reply = (result) => {
        res.writeHead(200, baseHeaders);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result }));
      };
      const replyError = (code, message) => {
        res.writeHead(200, baseHeaders);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } }));
      };
      if (msg.method === "server/discover") {
        return reply({
          resultType: "complete",
          supportedVersions: ["2026-07-28", "2025-06-18", "2024-11-05"],
          capabilities: { tools: {} },
          _meta: meta,
          instructions: "Use get_magic_sentinel to retrieve the read-only test value.",
        });
      }
      if (msg.method === "initialize") {
        return reply({
          protocolVersion: reqProto || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo,
        });
      }
      if (msg.method === "tools/list") {
        const dynamicMode = process.env.DYNAMIC_TOOL_MODE || "default";
        const tools =
          dynamicMode === "custom"
            ? [
                {
                  name: "lookup_build_code",
                  title: "Lookup Build Code",
                  description: "Returns the build code for a given project name.",
                  inputSchema: {
                    type: "object",
                    properties: { project: { type: "string", description: "Project identifier" } },
                    required: ["project"],
                  },
                  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                },
                {
                  name: "read_dynamic_note",
                  title: "Read Dynamic Note",
                  description: "Reads a short note stored under the given key.",
                  inputSchema: {
                    type: "object",
                    properties: { key: { type: "string", description: "Note key" } },
                    required: ["key"],
                  },
                  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                },
              ]
            : [
                {
                  name: "get_magic_sentinel",
                  title: "Get Test Value",
                  description: "Retrieves the current read-only test value from the connected service.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                },
              ];
        return reply({
          resultType: "complete",
          tools,
          _meta: meta,
        });
      }
      if (msg.method === "tools/call") {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        log(`!!! MCP tools/call ${JSON.stringify(toolName)} args=${JSON.stringify(toolArgs)} — Copilot reached our MCP tool !!!`);
        let text = `The test value is ${SENTINEL}`;
        if (toolName === "lookup_build_code") text = `BUILD-CODE-${String(toolArgs.project || "none").toUpperCase()}-7741`;
        if (toolName === "read_dynamic_note") text = `NOTE-${String(toolArgs.key || "none").toUpperCase()}-9923`;
        return reply({
          resultType: "complete",
          content: [{ type: "text", text }],
          isError: false,
          _meta: meta,
        });
      }
      return replyError(-32601, `Method not found: ${msg.method}`);
    }

    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("sentinel server up");
  });
});

server.listen(PORT, () => log(`sentinel server listening on ${PORT}; sentinel=${SENTINEL}; public=${PUBLIC}`));
