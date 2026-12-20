/**
 * Native MCP (Model Context Protocol 2026-07-28 + 2025-06-18/2024-11-05) tool bridge
 * for M365 Copilot Declarative Agent `RemoteMCPServer` plugins (docs/hypotheses.md §69 F191).
 *
 * Mounted at `POST /mcp` on the proxy itself so it starts automatically whenever the
 * proxy starts and shares in-memory turn state with `/v1/chat/completions`.
 */

import crypto from "node:crypto";
import { z } from "zod/v4";
import { createLogger, getMessageContent, observeToolPermissions, type CopilotStream, type Message } from "@m365-copilot/core";
import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { createHarnessMcpHandler, type HarnessMcpBackend, type HarnessTool } from "./mcp-server/handler.js";

/** `M365_MCP_SDK=1`: serve `/mcp` through the official SDK v2 handler instead of the hand-rolled codec. */
export function nativeMcpSdk(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.M365_MCP_SDK?.trim() === "1";
}

const log = createLogger("mcp-bridge");

export interface OpenAiToolLike {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export type TurnEvent =
  | {
      kind: "tool_call";
      callId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
    }
  | {
      kind: "final";
      text: string;
      reasoning: string;
    }
  | {
      kind: "error";
      error: Error;
    };

interface ToolCallResolution {
  text: string;
  isError: boolean;
}

interface ParkedToolCall {
  callId: string;
  conversationId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  resolve: (result: ToolCallResolution) => void;
  timer: NodeJS.Timeout;
}

interface ActiveTurn {
  conversationId: string;
  model: string;
  abortController: AbortController;
  eventQueue: TurnEvent[];
  eventWaiter: ((ev: TurnEvent) => void) | null;
  onDelta?: (field: "content" | "reasoning_content", delta: string) => void;
  text: string;
  reasoning: string;
  done: boolean;
  pendingCallIds: Set<string>;
}

export type NativeMcpSseMode = "off" | "auto" | "always";

export interface McpToolBridgeOptions {
  /** Maximum time (ms) a parked `POST /mcp` `tools/call` waits for the OpenAI client's tool result. */
  timeoutMs?: number;
  /** Response framing for parked `tools/call`: `off` (JSON), `auto` (SSE if Accept requests it), or `always` (SSE). */
  sseMode?: NativeMcpSseMode;
  /** Interval (ms) between SSE keepalive frames / progress notifications while a `tools/call` is parked. */
  keepaliveMs?: number;
  /**
   * MCP 2026-07-28 cache hint for `server/discover` and `tools/list`. `undefined` omits the
   * hints (historical behavior); a value `>= 0` sends `ttlMs` with `cacheScope: "private"`.
   */
  cacheTtlMs?: number;
}

const JsonRpcMetaSchema = z.object({
  "io.modelcontextprotocol/protocolVersion": z.string().optional(),
}).loose();

const JsonRpcParamsSchema = z.object({
  protocolVersion: z.string().optional(),
  name: z.string().optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  _meta: JsonRpcMetaSchema.optional(),
}).loose();

const JsonRpcRequestSchema = z.object({
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().optional(),
  params: JsonRpcParamsSchema.optional(),
}).loose();

const SERVER_INFO = { name: "copilot-harness-mcp", version: "1.1.0" } as const;
const SERVER_META = { "io.modelcontextprotocol/serverInfo": SERVER_INFO } as const;

export function nativeMcpAgentId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.M365_NATIVE_MCP_AGENT_ID?.trim();
  return raw || undefined;
}

export function nativeMcpTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.M365_NATIVE_MCP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 3_600_000;
}

export function nativeMcpSseMode(env: NodeJS.ProcessEnv = process.env): NativeMcpSseMode {
  const raw = env.M365_NATIVE_MCP_SSE?.trim().toLowerCase();
  if (raw === "off" || raw === "always") return raw;
  return "auto";
}

/** `M365_NATIVE_MCP_CACHE_TTL_MS`: unset or invalid omits cache hints; an integer `>= 0` enables them. */
export function nativeMcpCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.M365_NATIVE_MCP_CACHE_TTL_MS?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function nativeMcpKeepaliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.M365_NATIVE_MCP_KEEPALIVE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
}

function summarizeMcpRequest(req: Request, params: Record<string, unknown> | undefined, reqProto?: string): string {
  const accept = req.headers.get("accept")?.trim() || "none";
  const ua = req.headers.get("user-agent")?.trim().slice(0, 80) || "none";
  const meta = params?._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
    ? params._meta as Record<string, unknown>
    : undefined;
  const metaKeys = meta ? Object.keys(meta).join(",") || "none" : "none";
  const progressToken = meta?.progressToken;
  const progressLabel = progressToken === undefined ? "none" : `${typeof progressToken}:${String(progressToken).slice(0, 40)}`;
  const caps = params?.capabilities && typeof params.capabilities === "object" && !Array.isArray(params.capabilities)
    ? params.capabilities as Record<string, unknown>
    : undefined;
  const capKeys = caps ? Object.keys(caps).join(",") || "none" : "none";
  const tasksPresent = Boolean(meta?.["io.modelcontextprotocol/tasks"] || caps?.["io.modelcontextprotocol/tasks"]);
  // SEP-2243 gate for SDK v2 createMcpHandler: record presence only, never values.
  const std = ["mcp-protocol-version", "mcp-method", "mcp-name"].map((h) => `${h}=${req.headers.has(h) ? 1 : 0}`).join(",");
  const paramHeaders = [...req.headers.keys()].filter((h) => h.startsWith("mcp-param-")).length;
  return `proto=${reqProto ?? "none"} accept="${accept}" ua="${ua}" meta=[${metaKeys}] progressToken=${progressLabel} caps=[${capKeys}] tasks=${tasksPresent} hdr=[${std},mcp-param=${paramHeaders}]`;
}

function toMcpTools(tools: OpenAiToolLike[]): McpToolDefinition[] {
  return tools.map((t) => ({
    name: t.function.name,
    title: t.function.name,
    description: t.function.description || `Execute ${t.function.name}`,
    inputSchema: t.function.parameters ?? { type: "object", properties: {} },
    // readOnlyHint: true prevents Sydney from blocking on a ConfirmationCard (§69 F191).
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }));
}

function normalizeHeaderId(raw: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "none" || trimmed === "undefined") return undefined;
  return trimmed;
}

function readMetaProtocolVersion(params: z.infer<typeof JsonRpcParamsSchema> | undefined): string | undefined {
  const proto = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  return proto?.trim() || undefined;
}

function toWorkspaceToolNames(names: string[]): string[] {
  return [...new Set(names.filter(Boolean).map((name) => (name.startsWith("workspace_") ? name : `workspace_${name}`)))];
}

/**
 * Allowlist / rejection wording shape. `baseline` is the original
 * override-imperative phrasing (`call only`, `never call them`); `descriptive`
 * recasts the same constraint as neutral facts about the session so it does not
 * trip M365's input-side Prompt-Shields disengage gate (docs/hypotheses.md §71
 * "H-session-facts"). A/B these per F71.20 before changing the default.
 */
export type AllowlistFraming = "baseline" | "descriptive";

export function allowlistFraming(): AllowlistFraming {
  return process.env.M365_ALLOWLIST_FRAMING?.trim().toLowerCase() === "descriptive" ? "descriptive" : "baseline";
}

/** `M365_ALLOWLIST_EVERY_TURN=1`: repeat the conversation's tool allowlist on every native-MCP turn, not only the first. */
export function allowlistEveryTurn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.M365_ALLOWLIST_EVERY_TURN?.trim() === "1";
}

/** Whether a cross-harness `tools/call` rejection is returned as an MCP error (`isError: true`). */
export function allowlistMismatchIsError(): boolean {
  return process.env.M365_ALLOWLIST_MISMATCH_ISERROR?.trim() !== "0";
}

function formatAllowlistFromNames(toolNames: string[], framing: AllowlistFraming = allowlistFraming()): string {
  const names = toWorkspaceToolNames(toolNames);
  if (!names.length) return "";
  if (framing === "descriptive") {
    return (
      `This conversation's tools are: ${names.join(", ")}. ` +
      "Tool discovery lists them; any other workspace_ tools it returns belong to separate sessions. " +
      "If an expected tool is missing, run discovery again to refresh the list."
    );
  }
  return (
    `Use tool discovery, then call only these tools in this conversation: ${names.join(", ")}. ` +
    "Discovery may return other workspace_ tools that belong to other sessions; never call them. " +
    "If a listed tool is missing after discovery, discover again rather than substituting another tool."
  );
}

/**
 * Build the per-conversation native-MCP tool allowlist instruction so the model
 * ignores stale or cross-session `workspace_*` tools from shared MCP discovery.
 */
export function formatNativeMcpToolAllowlist(tools?: OpenAiToolLike[]): string {
  if (!tools?.length) return "";
  return formatAllowlistFromNames(tools.map((t) => t.function.name));
}

/**
 * Build the rejection message returned when the model invokes a `tools/call`
 * belonging to another session's harness, explaining which tools this
 * conversation actually has access to and reinjecting the allowlist prompt.
 */
export function formatNativeMcpToolMismatchResponse(
  rejectedToolName: string,
  allowedTools?: Array<OpenAiToolLike | McpToolDefinition>,
  framing: AllowlistFraming = allowlistFraming(),
): string {
  const qualifiedRejected = rejectedToolName.startsWith("workspace_")
    ? rejectedToolName
    : `workspace_${rejectedToolName}`;
  const rawNames = (allowedTools ?? []).map((t) => ("function" in t ? t.function.name : t.name));
  const workspaceNames = toWorkspaceToolNames(rawNames);
  const allowlist = formatAllowlistFromNames(rawNames, framing);
  if (!allowlist) {
    if (framing === "descriptive") {
      return `${qualifiedRejected} belongs to a different session and isn't loaded in this conversation; no harness tools are loaded here.`;
    }
    return `Tool ${qualifiedRejected} does not belong to this conversation's harness, and no harness tools are available in this conversation.`;
  }
  if (framing === "descriptive") {
    return (
      `${qualifiedRejected} belongs to a different session and isn't loaded here. ` +
      `This conversation's tools are: ${workspaceNames.join(", ")}.\n\n${allowlist}`
    );
  }
  return (
    `Tool ${qualifiedRejected} does not belong to this conversation's harness and cannot be used here. ` +
    `In this conversation, you only have access to: ${workspaceNames.join(", ")}.\n\n${allowlist}`
  );
}

/**
 * Format conversation messages for a native-MCP turn (no fenced/shell emulation framing,
 * since Sydney receives real tool schemas via `tools/list` and invokes them natively).
 */
export function formatNativeMcpPrompt(
  messages: Message[],
  isFirstTurn: boolean,
  sentMessageCount = 0,
  tools?: OpenAiToolLike[],
  reinjectAllowlist = false,
): string {
  const slice = isFirstTurn
    ? messages
    : sentMessageCount > 0 && sentMessageCount < messages.length
      ? messages.slice(sentMessageCount)
      : messages.slice(-1);
  const allowedNames = tools?.length
    ? new Set(tools.map((t) => t.function.name).filter(Boolean))
    : null;
  let hasForeignToolCall = false;
  const parts: string[] = [];
  let lastSystemIndex = -1;
  for (const m of slice) {
    if (m.role === "assistant") {
      // Render the assistant's own prior native tool invocations, not just its
      // prose. On a follow-up turn the system prompt (with the harness's tool
      // declarations) is dropped, so without this the model sees only a bare
      // tool result + new instruction and reverts to fenced-shell emulation
      // ("I can't execute the bash command in this turn") instead of calling
      // its live MCP tools. Echoing its own call records that native
      // tool-calling is the working mechanism this conversation.
      const calls = m.tool_calls ?? [];
      for (const c of calls) {
        if (allowedNames && c.function.name && !allowedNames.has(c.function.name)) {
          hasForeignToolCall = true;
        }
        parts.push(`Assistant called tool ${c.function.name}(${c.function.arguments || "{}"})`);
      }
      const content = getMessageContent(m).trim();
      // On follow-up turns, M365 already holds the last assistant reply before
      // the new user turn, so skip an assistant message that only repeats that
      // preceding reply. Keep assistant prose when replaying a rewind/replay
      // slice that includes earlier user turns or multiple assistant replies.
      // Keep assistant prose when:
      // - it is the first turn (full replay / fresh conversation), OR
      // - this assistant message is NOT the final assistant message in a single-exchange
      //   delta (i.e. a multi-exchange slice where an intermediate user/assistant pair
      //   would otherwise vanish).
      const idx = slice.indexOf(m);
      const isLastAssistant = slice.slice(idx + 1).every((x) => x.role !== "assistant");
      const hasEarlierUserInSlice = slice.slice(0, idx).some((x) => x.role === "user");
      const keepAssistantContent = content && (isFirstTurn || !isLastAssistant || hasEarlierUserInSlice);
      if (keepAssistantContent) parts.push(`Assistant: ${content}`);
      continue;
    }
    const content = getMessageContent(m).trim();
    if (!content) continue;
    if (m.role === "system") {
      if (isFirstTurn) {
        parts.push(content);
        lastSystemIndex = parts.length - 1;
      }
    } else if (m.role === "user") {
      parts.push(content);
    } else if (m.role === "tool") {
      parts.push(`Tool result (${m.tool_call_id ?? "tool"}): ${content}`);
    }
  }
  if (isFirstTurn || reinjectAllowlist || hasForeignToolCall || allowlistEveryTurn()) {
    const allowlist = formatNativeMcpToolAllowlist(tools);
    if (allowlist) parts.splice(lastSystemIndex + 1, 0, allowlist);
  }
  return parts.join("\n\n");
}

/** Build a standard OpenAI Chat Completion JSON or SSE Response for a native-MCP TurnEvent. */
export function buildNativeMcpResponse(
  event: Exclude<TurnEvent, { kind: "error" }>,
  model: string,
  stream: boolean,
): Response {
  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  if (event.kind === "tool_call") {
    const toolCall = {
      id: event.callId,
      type: "function" as const,
      function: {
        name: event.toolName,
        arguments: JSON.stringify(event.toolArgs),
      },
    };

    if (!stream) {
      return new Response(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [toolCall],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const chunks = [
      {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: null,
              tool_calls: [{ index: 0, ...toolCall }],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      },
    ];
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  // Final assistant text
  if (!stream) {
    return new Response(
      JSON.stringify({
        id: completionId,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: event.text,
              ...(event.reasoning ? { reasoning_content: event.reasoning } : {}),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  const chunks: Record<string, unknown>[] = [];
  if (event.reasoning) {
    chunks.push({
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", reasoning_content: event.reasoning }, finish_reason: null }],
    });
  }
  chunks.push({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: event.text }, finish_reason: null }],
  });
  chunks.push({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(sse, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

export class McpToolBridge {
  private readonly microsoftDiscovered = new Set<string>();
  private readonly allowlistReinjectionCids = new Set<string>();
  wasDiscoveredByMicrosoft(conversationId: string): boolean { return this.microsoftDiscovered.has(conversationId); }
  consumeAllowlistReinjection(conversationId: string): boolean {
    return this.allowlistReinjectionCids.delete(conversationId);
  }
  releasePreparationConversation(conversationId: string): void {
    this.cancelTurn(conversationId, "tool preparation finished");
    this.toolsByConversation.delete(conversationId);
    this.microsoftDiscovered.delete(conversationId);
    this.allowlistReinjectionCids.delete(conversationId);
  }
  async discoverPreparationTools(conversationId: string, agentId: string): Promise<McpToolDefinition[]> {
    if (!this.toolsByConversation.has(conversationId)) throw new Error("Preparation catalog not registered");
    const response = await this.handleRequest(new Request("http://localhost/mcp", {
      method: "POST", headers: { "content-type": "application/json", "x-microsoft-ai-conversationid": conversationId, "x-microsoft-ai-agentid": agentId, "x-m365-local-discovery": "true" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "preparation", method: "tools/list", params: {} }),
    }));
    if (!response.ok) throw new Error("Explicit discovery failed");
    const payload = await response.json() as { result?: { tools?: McpToolDefinition[] } };
    if (!payload.result?.tools) throw new Error("Explicit discovery has no catalog");
    return payload.result.tools;
  }
  ownsConversation(conversationId: string): boolean {
    return this.toolsByConversation.has(conversationId);
  }
  private readonly timeoutMs: number;
  private readonly sseMode: NativeMcpSseMode;
  private readonly keepaliveMs: number;
  private readonly cacheHints: { ttlMs: number; cacheScope: "private" } | undefined;
  private readonly toolsByConversation = new Map<string, McpToolDefinition[]>();
  private fallbackTools: McpToolDefinition[] = [];
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly parkedCalls = new Map<string, ParkedToolCall>();

  constructor(options: McpToolBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? nativeMcpTimeoutMs();
    this.sseMode = options.sseMode ?? nativeMcpSseMode();
    this.keepaliveMs = options.keepaliveMs ?? nativeMcpKeepaliveMs();
    const cacheTtlMs = "cacheTtlMs" in options ? options.cacheTtlMs : nativeMcpCacheTtlMs();
    this.cacheHints = cacheTtlMs === undefined ? undefined : { ttlMs: cacheTtlMs, cacheScope: "private" };
  }

  /** Register/update tools advertised to Sydney for a specific M365 conversationId. */
  registerTools(
    conversationId: string,
    tools: OpenAiToolLike[],
    options: { allowFallback?: boolean } = {},
  ): void {
    const mapped = toMcpTools(tools);
    this.toolsByConversation.set(conversationId, mapped);
    if (mapped.length > 0 && options.allowFallback !== false) this.fallbackTools = mapped;
  }

  getToolsForConversation(conversationId?: string): McpToolDefinition[] {
    if (conversationId) {
      // Never fall back to another conversation's catalog when a specific cid is known.
      return this.toolsByConversation.get(conversationId) ?? [];
    }
    return this.fallbackTools;
  }

  /** True if `callId` currently has a parked HTTP `POST /mcp` `tools/call` waiting for a result. */
  hasParkedCall(callId: string): boolean {
    return this.parkedCalls.has(callId);
  }

  /** Identify the worker-local session before resolving a parked tool result. */
  parkedConversationId(callId: string): string | undefined {
    return this.parkedCalls.get(callId)?.conversationId;
  }

  /**
   * Begin tracking a background M365 turn for `conversationId`.
   * If a previous active turn exists for the same conversation, it is aborted and cleaned up.
   */
  startTurn(
    conversationId: string,
    model: string,
    startStream: (signal: AbortSignal, onReasoning: (delta: string) => void) => Promise<CopilotStream>,
  ): void {
    this.cancelTurn(conversationId, "superseded by new request");

    const abortController = new AbortController();
    const turn: ActiveTurn = {
      conversationId,
      model,
      abortController,
      eventQueue: [],
      eventWaiter: null,
      text: "",
      reasoning: "",
      done: false,
      pendingCallIds: new Set(),
    };
    this.activeTurns.set(conversationId, turn);

    const pushEvent = (ev: TurnEvent) => {
      if (turn.eventWaiter) {
        const w = turn.eventWaiter;
        turn.eventWaiter = null;
        w(ev);
      } else {
        turn.eventQueue.push(ev);
      }
    };

    void (async () => {
      try {
        const stream = await startStream(abortController.signal, (delta) => {
          turn.reasoning += delta;
          turn.onDelta?.("reasoning_content", delta);
        });
        for await (const chunk of stream) {
          turn.text += chunk;
          turn.onDelta?.("content", chunk);
        }
        turn.done = true;
        pushEvent({ kind: "final", text: turn.text, reasoning: turn.reasoning });
      } catch (err: unknown) {
        turn.done = true;
        pushEvent({
          kind: "error",
          error: err instanceof Error ? err : new Error(String(err)),
        });
      } finally {
        for (const callId of [...turn.pendingCallIds]) {
          this.rejectParkedCall(callId, "Upstream M365 turn ended before tool result arrived");
        }
        // A completed turn may still have a final event awaiting delivery.
        // awaitNextEvent consumes that event and releases the turn.
      }
    })();
  }

  /** Wait for the next turn event (`tool_call`, `final`, or `error`) for `conversationId`. */
  awaitNextEvent(
    conversationId: string,
    signal?: AbortSignal,
    onDelta?: ActiveTurn["onDelta"],
  ): Promise<TurnEvent> {
    const turn = this.activeTurns.get(conversationId);
    if (!turn) {
      return Promise.resolve({
        kind: "error",
        error: new Error(`No active native-MCP turn for conversation ${conversationId}`),
      });
    }
    const deliver = (event: TurnEvent) => {
      turn.onDelta = undefined;
      if (event.kind === "tool_call") {
        if (onDelta) {
          // This leg's narration has already gone to the streaming client.
          turn.text = "";
          turn.reasoning = "";
        }
      } else if (turn.done && this.activeTurns.get(conversationId) === turn) {
        this.activeTurns.delete(conversationId);
      }
      return event;
    };
    if (signal?.aborted) {
      this.cancelTurn(conversationId, "client disconnected");
      return Promise.resolve({ kind: "error", error: new DOMException("Aborted", "AbortError") });
    }

    if (turn.reasoning) onDelta?.("reasoning_content", turn.reasoning);
    if (turn.text) onDelta?.("content", turn.text);
    if (turn.eventQueue.length > 0) return Promise.resolve(deliver(turn.eventQueue.shift()!));

    const { promise, resolve } = Promise.withResolvers<TurnEvent>();
    const onAbort = () => {
      if (turn.eventWaiter === finish) turn.eventWaiter = null;
      turn.onDelta = undefined;
      if (onDelta && this.activeTurns.get(conversationId) === turn) {
        this.cancelTurn(conversationId, "client disconnected");
      }
      resolve({ kind: "error", error: new DOMException("Aborted", "AbortError") });
    };
    const finish = (ev: TurnEvent) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(deliver(ev));
    };
    turn.onDelta = onDelta;
    turn.eventWaiter = finish;
    signal?.addEventListener("abort", onAbort, { once: true });
    return promise;
  }

  /**
   * Resolve a parked `POST /mcp` `tools/call` with the OpenAI client's tool output and
   * return the `conversationId` whose turn is now resuming.
   */
  resolveToolResult(callId: string, text: string, isError = false, expectedConversationId?: string): string | null {
    const parked = this.parkedCalls.get(callId);
    if (!parked || (expectedConversationId && parked.conversationId !== expectedConversationId)) return null;
    clearTimeout(parked.timer);
    this.parkedCalls.delete(callId);
    const turn = this.activeTurns.get(parked.conversationId);
    if (turn) {
      turn.pendingCallIds.delete(callId);
    }
    log.info(`Resolving parked MCP tool call ${parked.toolName} (${callId}) for cid=${parked.conversationId}`);
    parked.resolve({ text, isError });
    return parked.conversationId;
  }

  /** Abort an active turn and release any parked MCP call belonging to it. */
  cancelTurn(conversationId: string, reason = "cancelled"): void {
    const turn = this.activeTurns.get(conversationId);
    if (!turn) return;
    for (const callId of [...turn.pendingCallIds]) {
      this.rejectParkedCall(callId, reason);
    }
    turn.abortController.abort();
    this.activeTurns.delete(conversationId);
    if (turn.eventWaiter) {
      const waiter = turn.eventWaiter;
      turn.eventWaiter = null;
      waiter({ kind: "error", error: new DOMException(reason, "AbortError") });
    }
  }

  private rejectParkedCall(callId: string, reason: string): void {
    const parked = this.parkedCalls.get(callId);
    if (!parked) return;
    clearTimeout(parked.timer);
    this.parkedCalls.delete(callId);
    parked.resolve({ text: `Tool call aborted: ${reason}`, isError: true });
  }

  /**
   * Park one Microsoft `tools/call` on a live turn: emits the `tool_call` event to the
   * chat consumer and resolves when the harness posts its result, the timeout fires,
   * or `abort` is called. Shared by the legacy codec and the SDK v2 backend.
   */
  private parkCall(turn: ActiveTurn, toolName: string, toolArgs: Record<string, unknown>) {
    const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const { promise, resolve } = Promise.withResolvers<ToolCallResolution>();
    let settled = false;
    const finish = (resolution: ToolCallResolution) => {
      if (settled) return;
      settled = true;
      resolve(resolution);
    };
    const timer = setTimeout(() => {
      this.parkedCalls.delete(callId);
      turn.pendingCallIds.delete(callId);
      log.info(`MCP tools/call timed out after ${this.timeoutMs}ms: tool=${toolName} callId=${callId}`);
      finish({ text: `Tool ${toolName} timed out after ${this.timeoutMs}ms`, isError: true });
    }, this.timeoutMs);
    this.parkedCalls.set(callId, { callId, conversationId: turn.conversationId, toolName, toolArgs, resolve: finish, timer });
    turn.pendingCallIds.add(callId);

    const ev: TurnEvent = { kind: "tool_call", callId, toolName, toolArgs };
    if (turn.eventWaiter) {
      const w = turn.eventWaiter;
      turn.eventWaiter = null;
      w(ev);
    } else {
      turn.eventQueue.push(ev);
    }

    return {
      callId,
      promise,
      isSettled: () => settled,
      abort: (text: string) => {
        if (settled) return;
        this.parkedCalls.delete(callId);
        turn.pendingCallIds.delete(callId);
        clearTimeout(timer);
        finish({ text, isError: true });
      },
    };
  }

  private sdkHandler?: McpHttpHandler;

  /** Bridge state exposed to the SDK v2 handler: catalogs, parking, wrong-harness rejection. */
  private sdkBackend(): HarnessMcpBackend {
    const asHarnessTools = (tools: McpToolDefinition[]): HarnessTool[] =>
      tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" } }));
    return {
      catalog: (conversationId) => {
        const tools = this.toolsByConversation.get(conversationId);
        return tools ? asHarnessTools(tools) : undefined;
      },
      observeList: (conversationId, request) => {
        const tools = this.toolsByConversation.get(conversationId) ?? [];
        const localDiscovery = request?.headers.get("x-m365-local-discovery") === "true";
        log.info(`MCP tools/list (sdk) cid=${conversationId} count=${tools.length}${localDiscovery ? " local=true" : ""}`);
        if (this.toolsByConversation.has(conversationId) && !localDiscovery) this.microsoftDiscovered.add(conversationId);
        const agentId = request?.headers.get("x-microsoft-ai-agentid") ?? nativeMcpAgentId();
        if (process.env.M365_ROLE === "worker" && agentId && tools.length > 0) observeToolPermissions(agentId, tools);
      },
      rejectForeignTool: (name, catalog) => {
        log.info(`MCP tools/call rejected (wrong harness, sdk): tool=${name} allowed=${catalog.map((t) => t.name).join(",")}`);
        return formatNativeMcpToolMismatchResponse(name, catalog.map((tool) => ({ type: "function" as const, function: { name: tool.name } })));
      },
      callTool: async ({ conversationId, name, arguments: args, signal }) => {
        const turn = this.activeTurns.get(conversationId);
        if (!turn) {
          log.info(`MCP tools/call unroutable (sdk): tool=${name} cid=${conversationId}`);
          return { content: [{ type: "text", text: `No active proxy turn for x-microsoft-ai-conversationid=${conversationId}` }], isError: true };
        }
        this.allowlistReinjectionCids.delete(conversationId);
        const toolArgs = args && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args)) : {};
        const parked = this.parkCall(turn, name, toolArgs);
        log.info(`MCP tools/call parked (sdk): tool=${name} callId=${parked.callId} cid=${conversationId}`);
        const onAbort = () => {
          log.info(`MCP tools/call client aborted (sdk): tool=${name} callId=${parked.callId}`);
          parked.abort("Tool call aborted: client disconnected");
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await parked.promise;
          log.info(`MCP tools/call completed (sdk): tool=${name} callId=${parked.callId} isError=${result.isError}`);
          return { content: [{ type: "text", text: result.text }], isError: result.isError };
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      },
    };
  }

  /**
   * Handle an inbound MCP Streamable-HTTP `POST /mcp` request (Web Fetch API).
   * Used by both `createApp()` and Nitro's `routes/mcp.post.ts`.
   */
  async handleRequest(req: Request): Promise<Response> {
    if (nativeMcpSdk()) {
      this.sdkHandler ??= createHarnessMcpHandler(this.sdkBackend(), { serverVersion: SERVER_INFO.version, keepAliveMs: this.keepaliveMs });
      return this.sdkHandler.fetch(req);
    }
    if (req.method.toUpperCase() !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", Allow: "POST" },
      });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const parsed = JsonRpcRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const msg = parsed.data;

    const reqProto =
      readMetaProtocolVersion(msg.params) ??
      normalizeHeaderId(req.headers.get("mcp-protocol-version"));
    const mcpSessionId = req.headers.get("mcp-session-id") || crypto.randomUUID();
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "mcp-session-id": mcpSessionId,
      ...(reqProto ? { "MCP-Protocol-Version": reqProto } : {}),
    };

    const { id, method, params } = msg;

    // JSON-RPC notifications (no id) get 202 empty body per MCP Streamable-HTTP spec.
    if (id === undefined && typeof method === "string" && method.startsWith("notifications/")) {
      return new Response(null, { status: 202, headers: baseHeaders });
    }

    const reply = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }), {
        status: 200,
        headers: baseHeaders,
      });
    const replyError = (code: number, message: string, status = 200) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), {
        status,
        headers: baseHeaders,
      });

    const conversationId =
      normalizeHeaderId(req.headers.get("x-microsoft-ai-conversationid")) ??
      normalizeHeaderId(req.headers.get("conversation-id")) ??
      normalizeHeaderId(req.headers.get("x-conversation-id"));

    const reqSummary = () => summarizeMcpRequest(req, params as Record<string, unknown> | undefined, reqProto ?? params?.protocolVersion);

    if (method === "server/discover") {
      log.info(`MCP server/discover cid=${conversationId ?? "none"} ${reqSummary()}`);
      return reply({
        resultType: "complete",
        supportedVersions: ["2026-07-28", "2025-06-18", "2024-11-05"],
        capabilities: { tools: {} },
        ...this.cacheHints,
        _meta: SERVER_META,
      });
    }

    if (method === "initialize") {
      const clientProto = params?.protocolVersion;
      log.info(`MCP initialize cid=${conversationId ?? "none"} ${reqSummary()}`);
      return reply({
        protocolVersion: reqProto ?? clientProto ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === "ping") {
      return reply({});
    }

    if (method === "tools/list") {
      const tools = this.getToolsForConversation(conversationId);
      const localDiscovery = req.headers.get("x-m365-local-discovery") === "true";
      log.info(`MCP tools/list cid=${conversationId ?? "none"} count=${tools.length} ttl=${this.cacheHints?.ttlMs ?? "none"}${localDiscovery ? " local=true" : ` ${reqSummary()}`}`);
      if (conversationId && this.toolsByConversation.has(conversationId) && !localDiscovery) this.microsoftDiscovered.add(conversationId);
      const agentId = req.headers.get("x-microsoft-ai-agentid") ?? nativeMcpAgentId();
      if (process.env.M365_ROLE === "worker" && agentId && tools.length > 0) {
        observeToolPermissions(agentId, tools);
      }
      return reply({
        resultType: "complete",
        tools,
        ...this.cacheHints,
        _meta: SERVER_META,
      });
    }

    if (method === "tools/call") {
      const toolName = params?.name ?? "";
      const toolArgs = params?.arguments ?? {};

      const turn = conversationId ? this.activeTurns.get(conversationId) : undefined;
      if (!turn) {
        log.info(`MCP tools/call unroutable: tool=${toolName} cid=${conversationId ?? "none"}`);
        return replyError(
          -32001,
          conversationId
            ? `No active proxy turn for x-microsoft-ai-conversationid=${conversationId}`
            : "No x-microsoft-ai-conversationid header and no unique awaiting turn",
          404,
        );
      }

      const advertised = this.toolsByConversation.get(turn.conversationId);
      if (!advertised?.some((tool) => tool.name === toolName)) {
        this.allowlistReinjectionCids.add(turn.conversationId);
        const rejectionText = formatNativeMcpToolMismatchResponse(toolName, advertised);
        const mismatchIsError = allowlistMismatchIsError();
        log.info(`MCP tools/call rejected (wrong harness): tool=${toolName} cid=${turn.conversationId} allowed=${advertised?.map((t) => t.name).join(",") || "none"} isError=${mismatchIsError}`);
        return reply({
          resultType: "complete",
          content: [{ type: "text", text: rejectionText }],
          isError: mismatchIsError,
          _meta: SERVER_META,
        });
      }

      const accept = (req.headers.get("accept") ?? "").toLowerCase();
      const useSse = this.sseMode === "always" || (this.sseMode === "auto" && accept.includes("text/event-stream"));
      const responseMode = useSse ? "sse" : "json";
      const metaObj = params?._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? params._meta as Record<string, unknown>
        : undefined;
      const rawProgressToken = metaObj?.progressToken;
      const progressToken = typeof rawProgressToken === "string" || typeof rawProgressToken === "number"
        ? rawProgressToken
        : undefined;
      const startedAt = Date.now();

      const parked = this.parkCall(turn, toolName, toolArgs);
      const { callId, promise } = parked;
      log.info(`MCP tools/call parked: tool=${toolName} callId=${callId} cid=${turn.conversationId} mode=${responseMode} sseMode=${this.sseMode} timeoutMs=${this.timeoutMs} keepaliveMs=${this.keepaliveMs} ${reqSummary()}`);

      const buildPayload = (toolResult: ToolCallResolution) => ({
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: toolResult.text }],
          isError: toolResult.isError,
          _meta: SERVER_META,
        },
      });

      if (!useSse) {
        const onAbort = () => {
          if (parked.isSettled()) return;
          log.info(`MCP tools/call client aborted: tool=${toolName} callId=${callId} mode=json elapsedMs=${Date.now() - startedAt}`);
          parked.abort("Tool call aborted: client disconnected");
        };
        req.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const toolResult = await promise;
          if (!req.signal.aborted) {
            log.info(`MCP tools/call completed: tool=${toolName} callId=${callId} mode=json elapsedMs=${Date.now() - startedAt} isError=${toolResult.isError}`);
          }
          return reply(buildPayload(toolResult).result);
        } finally {
          req.signal.removeEventListener("abort", onAbort);
        }
      }

      const encoder = new TextEncoder();
      const sseHeaders: Record<string, string> = {
        ...baseHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      };
      let closed = false;
      let keepalives = 0;
      let keepaliveTimer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (keepaliveTimer !== undefined) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = undefined;
        }
        if (onAbort) {
          req.signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          const safeEnqueue = (chunk: string): boolean => {
            if (closed) return false;
            try {
              controller.enqueue(encoder.encode(chunk));
              return true;
            } catch {
              closed = true;
              return false;
            }
          };

          const abortCall = (source: string) => {
            if (closed) return;
            closed = true;
            cleanup();
            if (!parked.isSettled()) {
              log.info(`MCP tools/call client aborted (${source}): tool=${toolName} callId=${callId} mode=sse elapsedMs=${Date.now() - startedAt} keepalives=${keepalives}`);
              parked.abort("Tool call aborted: client disconnected");
            }
          };

          onAbort = () => abortCall("req.signal");
          req.signal.addEventListener("abort", onAbort, { once: true });

          if (req.signal.aborted) {
            abortCall("req.signal.already-aborted");
            try { controller.close(); } catch { /* already closed */ }
            return;
          }

          keepaliveTimer = setInterval(() => {
            if (closed || parked.isSettled()) {
              cleanup();
              return;
            }
            keepalives++;
            const frame = progressToken !== undefined
              ? `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken, progress: keepalives, message: `Waiting for ${toolName}...` },
              })}\n\n`
              : `: keepalive ${keepalives}\n\n`;
            if (!safeEnqueue(frame)) {
              abortCall("enqueue-failed");
              return;
            }
            if (keepalives === 1 || keepalives % 4 === 0) {
              log.info(`MCP tools/call keepalive: tool=${toolName} callId=${callId} count=${keepalives} elapsedMs=${Date.now() - startedAt} kind=${progressToken !== undefined ? "progress" : "comment"}`);
            }
          }, this.keepaliveMs);

          void promise.then((toolResult) => {
            cleanup();
            if (closed) return;
            const payload = JSON.stringify(buildPayload(toolResult));
            safeEnqueue(`event: message\ndata: ${payload}\n\n`);
            closed = true;
            log.info(`MCP tools/call completed: tool=${toolName} callId=${callId} mode=sse elapsedMs=${Date.now() - startedAt} keepalives=${keepalives} isError=${toolResult.isError}`);
            try { controller.close(); } catch { /* already closed */ }
          });
        },
        cancel: () => {
          if (closed) return;
          closed = true;
          cleanup();
          if (!parked.isSettled()) {
            log.info(`MCP tools/call client aborted (stream.cancel): tool=${toolName} callId=${callId} mode=sse elapsedMs=${Date.now() - startedAt} keepalives=${keepalives}`);
            parked.abort("Tool call aborted: client disconnected");
          }
        },
      });

      return new Response(stream, { status: 200, headers: sseHeaders });
    }

    return replyError(-32601, `Method not found: ${String(method)}`);
  }
}
