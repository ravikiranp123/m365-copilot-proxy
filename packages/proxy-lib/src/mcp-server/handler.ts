import { createMcpHandler, Server, type McpHttpHandler } from "@modelcontextprotocol/server";

/** One tool as advertised over MCP (raw JSON Schema; catalogs come from the harness). */
export interface HarnessTool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; [key: string]: unknown };
  annotations?: Record<string, unknown>;
}

export interface HarnessToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * What the MCP layer needs from the rest of the proxy. The SDK owns the wire;
 * catalog lookup and parking a call until the harness answers stay ours.
 */
export interface HarnessMcpBackend {
  /** The conversation's registered catalog, or `undefined` when the CID is unknown. */
  catalog(conversationId: string): HarnessTool[] | undefined;
  /** Deliver an advertised call to the harness; resolves with its result. Must honor `signal`. */
  callTool(call: { conversationId: string; name: string; arguments: unknown; signal: AbortSignal }): Promise<HarnessToolResult>;
  /** Text for a call to a tool outside the conversation's catalog (returned with `isError: true`). */
  rejectForeignTool(name: string, catalog: HarnessTool[], conversationId: string): HarnessToolResult;
  /** Optional side effects of a `tools/list` (discovery bookkeeping, permission observation). */
  observeList?(conversationId: string, request: Request | undefined): void;
}

export interface HarnessMcpHandlerOptions {
  serverVersion: string;
  /** SSE comment keepalive while a call is parked. SDK default 15 000 ms. */
  keepAliveMs?: number;
}

const CID_HEADERS = ["x-microsoft-ai-conversationid", "conversation-id", "x-conversation-id"] as const;

function conversationIdOf(request: Request | undefined): string | undefined {
  for (const header of CID_HEADERS) {
    const value = request?.headers.get(header)?.trim();
    if (value && value !== "none" && value !== "undefined") return value;
  }
  return undefined;
}

/**
 * MCP endpoint on the official SDK v2: serves 2026-07-28 per request and
 * 2025-era traffic statelessly from one fetch handler. Responses are always
 * SSE so a parked `tools/call` keeps the connection alive with comment frames.
 */
export function createHarnessMcpHandler(backend: HarnessMcpBackend, options: HarnessMcpHandlerOptions): McpHttpHandler {
  const sdk = createMcpHandler(({ requestInfo }) => {
    const conversationId = conversationIdOf(requestInfo);
    const server = new Server(
      { name: "copilot-harness-mcp", version: options.serverVersion },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler("tools/list", () => {
      if (conversationId) backend.observeList?.(conversationId, requestInfo);
      return { tools: (conversationId ? backend.catalog(conversationId) : undefined) ?? [] };
    });

    server.setRequestHandler("tools/call", async (request, ctx) => {
      const { name, arguments: args } = request.params;
      const catalog = conversationId ? backend.catalog(conversationId) : undefined;
      if (!conversationId || !catalog) {
        return { content: [{ type: "text", text: "No active proxy turn for this conversation." }], isError: true };
      }
      if (!catalog.some((tool) => tool.name === name)) {
        const rejection = backend.rejectForeignTool(name, catalog, conversationId);
        return { content: rejection.content, isError: rejection.isError };
      }
      const result = await backend.callTool({ conversationId, name, arguments: args ?? {}, signal: ctx.mcpReq.signal });
      return { content: result.content, isError: result.isError };
    });

    return server;
  }, { responseMode: "sse", keepAliveMs: options.keepAliveMs });

  return { ...sdk, fetch: (request, requestOptions) => withProtocolVersionHeader(request, sdk, requestOptions) };
}

/** `io.modelcontextprotocol/protocolVersion` from a JSON-RPC request's `_meta` envelope. */
function envelopeVersion(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || !("params" in body)) return undefined;
  const { params } = body;
  if (!params || typeof params !== "object" || !("_meta" in params)) return undefined;
  const meta = params._meta;
  if (!meta || typeof meta !== "object" || !("io.modelcontextprotocol/protocolVersion" in meta)) return undefined;
  const version = meta["io.modelcontextprotocol/protocolVersion"];
  return typeof version === "string" ? version : undefined;
}

/**
 * Microsoft 365 Copilot sometimes sends `server/discover` with a 2026-07-28 body
 * envelope but no `MCP-Protocol-Version` header (observed 2026-12-20). The SDK
 * rejects that with 400 / -32020, so copy the envelope's version into the header.
 * Only a missing header is filled; a present header is never changed.
 */
async function withProtocolVersionHeader(
  request: Request,
  sdk: McpHttpHandler,
  requestOptions?: Parameters<McpHttpHandler["fetch"]>[1],
): Promise<Response> {
  if (request.method !== "POST" || request.headers.has("mcp-protocol-version")) return sdk.fetch(request, requestOptions);
  const text = await request.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const headers = new Headers(request.headers);
  const version = envelopeVersion(body);
  if (version) headers.set("mcp-protocol-version", version);
  const rebuilt = new Request(request.url, { method: "POST", headers, body: text, signal: request.signal });
  return sdk.fetch(rebuilt, body === undefined ? requestOptions : { ...requestOptions, parsedBody: body });
}
