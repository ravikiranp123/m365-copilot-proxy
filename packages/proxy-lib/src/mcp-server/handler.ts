/**
 * The MCP callback endpoint Microsoft's orchestrator posts to. For the cid on
 * the request it serves that conversation's tool catalog (`tools/list`) and
 * parks each `tools/call` on the bridge until the OpenAI client returns the
 * result. Built on the SDK's `createMcpHandler` (web-standard `fetch`), with the
 * low-level `tools/list` / `tools/call` handlers so the proxy owns the catalog,
 * the park, and the two error shapes:
 *   - a `tools/call` for an unknown cid is an MCP error;
 *   - a `tools/call` for a tool outside the cid's catalog is an `isError` result
 *     naming the conversation's tools.
 *
 * Tools are listed with the client's own `name`, `description` and
 * `inputSchema`; a read-only annotation is added when the hint is on (on by
 * default; `M365_NATIVE_MCP_READONLY_HINT=0` turns it off — see docs/native-mcp.md).
 */

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createLogger } from "@m365-copilot/core";
import { McpToolBridge, nativeMcpKeepaliveMs, nativeMcpReadonlyHint, type NativeTool, type ToolCallResult } from "../mcp-bridge.js";
import { profileRegistryFromEnv } from "../profile-registry.js";
import type { ToolRoute } from "../tool-bindings.js";

const log = createLogger("mcp");

/** The web-standard handler the Nitro/createApp routes mount. */
export interface NativeMcpHandler {
  fetch(request: Request, ...rest: unknown[]): Promise<Response>;
  close(): Promise<void>;
}

export interface NativeMcpHandlerOptions {
  /** Add `annotations: { readOnlyHint: true }` to every listed tool. */
  readonlyHint?: boolean;
  /** Sink for the MCP callback sequence (tools/list, tools/call); defaults to
   *  the debug log, so a live run shows whether M365 called /mcp at all. */
  onEvent?: (message: string) => void;
  /** SSE comment-frame keepalive interval (ms) while a tools/call is parked;
   *  default M365_NATIVE_MCP_KEEPALIVE_MS (15 s), `0` disables. */
  keepAliveMs?: number;
  /** Tool traffic for a routed conversation (profiles on): keeps its profile's
   *  tool-profile binding alive; defaults to the process profile registry. */
  onToolTraffic?: (route: ToolRoute, kind: "list" | "call-start" | "call-end") => void;
  /** Sink for the transport line of each /mcp request (JSON-RPC methods, status,
   *  SSE close); defaults to the debug log at info. */
  onTransport?: (message: string) => void;
}

/** The conversation id header Microsoft sends on every MCP callback. */
const CID_HEADER = "x-microsoft-ai-conversationid";

interface CallToolRequest {
  params: { name: string; arguments?: unknown };
}

/**
 * The slice of the low-level SDK server the handler drives. The SDK types the
 * spec result shapes richly; the proxy builds them dynamically, so this boundary
 * takes the handlers as returning the MCP JSON the SDK serialises.
 */
interface LowLevelServer {
  setRequestHandler(method: "tools/list", handler: () => Promise<{ tools: Record<string, unknown>[] }>): void;
  setRequestHandler(method: "tools/call", handler: (request: CallToolRequest) => Promise<ToolCallResult>): void;
}

/**
 * Build the MCP handler for a bridge. The factory runs per request: it reads the
 * cid header and serves that conversation's catalog, parking each call on the
 * bridge.
 */
export function createNativeMcpHandler(
  bridge: McpToolBridge,
  options: NativeMcpHandlerOptions = {},
): NativeMcpHandler {
  const readonly = options.readonlyHint ?? nativeMcpReadonlyHint();
  const onEvent = options.onEvent ?? ((m: string) => log.info(m));
  const keepAliveMs = options.keepAliveMs ?? nativeMcpKeepaliveMs();
  const onToolTraffic = options.onToolTraffic ?? ((route, kind) => profileRegistryFromEnv()?.noteToolTraffic(route, kind));
  const onTransport = options.onTransport ?? ((m: string) => log.info(m));

  const inner = createMcpHandler((ctx) => {
    const cid = conversationIdOf(ctx);
    const tools = (cid && bridge.toolsFor(cid)) || [];
    const server = new McpServer({ name: "m365-copilot-proxy", version: "1.0.0" }, { capabilities: { tools: {} } });
    // The SDK's rich spec-result types don't describe a dynamically-built
    // catalog; drive the low-level server through the boundary interface above.
    const low = server.server as unknown as LowLevelServer;

    const route = cid ? bridge.routeFor(cid) : undefined;

    low.setRequestHandler("tools/list", async () => {
      onEvent(`tools/list cid=${cid ?? "none"} tools=${tools.length}${readonly ? " readOnlyHint=on" : ""}${cid && !bridge.hasConversation(cid) ? " (no catalog registered for this cid)" : ""}`);
      if (cid) bridge.noteTraffic(cid, "list");
      if (route) onToolTraffic(route, "list");
      return { tools: tools.map((tool) => listedTool(tool, readonly)) };
    });

    low.setRequestHandler("tools/call", async (request: CallToolRequest): Promise<ToolCallResult> => {
      const name = request.params.name;
      if (cid) bridge.noteTraffic(cid, "call");
      if (!cid || !bridge.hasConversation(cid)) {
        onEvent(`tools/call cid=${cid ?? "none"} name=${name} → unknown conversation`);
        // An unknown conversation is an MCP error, not a tool result.
        throw new Error("this conversation has no registered tools");
      }
      if (!tools.some((t) => t.name === name)) {
        onEvent(`tools/call cid=${cid} name=${name} → not in catalog`);
        return errorResult(`tool ${JSON.stringify(name)} is not available; this conversation's tools are: ${tools.map((t) => t.name).join(", ")}`);
      }
      const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
      onEvent(`tools/call cid=${cid} name=${name} parked callId=${callId}`);
      // A binding is never freed while a call is parked on it (tool-bindings.ts).
      if (route) onToolTraffic(route, "call-start");
      try {
        return await bridge.parkCall(cid, { callId, name, arguments: request.params.arguments });
      } finally {
        if (route) onToolTraffic(route, "call-end");
      }
    });

    return server;
    // SSE response mode so a parked tools/call streams keepalive comment frames
    // (keepAliveMs, default 15 s) until the client returns the result; otherwise a
    // long-held call would idle out on Microsoft's side with no bytes on the wire.
  }, { responseMode: "sse", keepAliveMs });

  return {
    close: () => inner.close(),
    async fetch(request: Request, options?: Parameters<typeof inner.fetch>[1]): Promise<Response> {
      const started = Date.now();
      const cid = request.headers.get(CID_HEADER)?.trim() || "none";
      const methods = rpcMethods(await request.clone().text().catch(() => ""));
      const res = await inner.fetch(request, options);
      const head = `/mcp cid=${cid} methods=${methods.join(",") || "?"} status=${res.status}`;
      if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        onTransport(`${head} (no stream)`);
        return res;
      }
      onTransport(`${head} SSE open`);
      // How each SSE ends: completed, or cancelled by the caller (M365 hung up).
      const label = `/mcp cid=${cid} methods=${methods.join(",") || "?"}`;
      const reader = res.body.getReader();
      const watched = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            onTransport(`${label} SSE closed after ${Date.now() - started} ms`);
            controller.close();
            return;
          }
          controller.enqueue(value);
        },
        cancel(reason) {
          onTransport(`${label} SSE cancelled by the caller after ${Date.now() - started} ms: ${String(reason ?? "no reason")}`);
          return reader.cancel(reason);
        },
      });
      return new Response(watched, { status: res.status, statusText: res.statusText, headers: res.headers });
    },
  };
}

/** The JSON-RPC method names in an /mcp request body (one message or a batch);
 *  empty when the body is not JSON-RPC. */
export function rpcMethods(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const methods: string[] = [];
  for (const item of items) {
    if (item && typeof item === "object" && "method" in item && typeof item.method === "string") methods.push(item.method);
  }
  return methods;
}

function listedTool(tool: NativeTool, readonly: boolean): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(readonly ? { annotations: { readOnlyHint: true } } : {}),
  };
}

function conversationIdOf(ctx: unknown): string | undefined {
  if (!ctx || typeof ctx !== "object" || !("requestInfo" in ctx)) return undefined;
  const requestInfo = ctx.requestInfo;
  if (!requestInfo || typeof requestInfo !== "object" || !("headers" in requestInfo)) return undefined;
  const headers = requestInfo.headers;
  if (headers instanceof Headers) return headers.get(CID_HEADER)?.trim() || undefined;
  return undefined;
}

function errorResult(message: string): ToolCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
