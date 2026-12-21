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

const log = createLogger("mcp-bridge");

/** Envelope for in-process MCP requests (local discovery) on the 2026-07-28 stateless protocol. */
const LOCAL_PROTOCOL_VERSION = "2026-07-28";
const LOCAL_META = {
  "io.modelcontextprotocol/protocolVersion": LOCAL_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "copilot-harness-local", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const McpToolDefinitionSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z.object({
    readOnlyHint: z.boolean(),
    destructiveHint: z.boolean(),
    idempotentHint: z.boolean(),
    openWorldHint: z.boolean(),
  }),
});

const ToolsListPayload = z.object({
  result: z.object({ tools: z.array(McpToolDefinitionSchema) }).optional(),
}).loose();

/** Last JSON-RPC message of an MCP response, whether framed as JSON or SSE. */
async function lastJsonRpcMessage(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  const last = data.at(-1);
  if (last === undefined) throw new Error("MCP response carried no message");
  return JSON.parse(last);
}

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

export interface McpToolBridgeOptions {
  /** Maximum time (ms) a parked `POST /mcp` `tools/call` waits for the OpenAI client's tool result. */
  timeoutMs?: number;
  /** Interval (ms) between SSE keepalive comments while a `tools/call` is parked. */
  keepaliveMs?: number;
}

const SERVER_VERSION = "1.1.0";

export function nativeMcpAgentId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.M365_NATIVE_MCP_AGENT_ID?.trim();
  return raw || undefined;
}

export function nativeMcpTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.M365_NATIVE_MCP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_800_000;
}

export function nativeMcpKeepaliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.M365_NATIVE_MCP_KEEPALIVE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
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

function toWorkspaceToolNames(names: string[]): string[] {
  return [...new Set(names.filter(Boolean).map((name) => (name.startsWith("workspace_") ? name : `workspace_${name}`)))];
}

function formatAllowlistFromNames(toolNames: string[], directHint = false): string {
  const names = toWorkspaceToolNames(toolNames);
  if (!names.length) return "";
  // On continuation turns (directHint, F71.25) Microsoft rejects the api_tool_*
  // wrappers and answers them internally with no content, so the discovery-first
  // guidance below wastes the turn. Replace it with a direct-call directive that
  // carries the same enumerated names, so the "call these directly" instruction
  // and the tool list travel as one block.
  if (directHint) {
    return (
      `You can call these tools directly by name in this conversation: ${names.join(", ")}, ` +
      "even if a tool is not in your visible function list. " +
      "If a tool-search or tool-call wrapper fails or reports that a tool is directly callable, call that tool directly by its exposed name instead of retrying the wrapper."
    );
  }
  return (
    `Use tool discovery, then call only these tools in this conversation: ${names.join(", ")}. ` +
    "Discovery may return other workspace_ tools that belong to other sessions; never call them. " +
    "If a listed tool is missing after discovery, or a call to it fails or returns no result, run discovery again and retry the call; " +
    "make at least 10 discovery-and-call attempts before giving up, and never substitute another tool."
  );
}

/**
 * Build the per-conversation native-MCP tool allowlist instruction so the model
 * ignores stale or cross-session `workspace_*` tools from shared MCP discovery.
 */
export function formatNativeMcpToolAllowlist(tools?: OpenAiToolLike[], directHint = false): string {
  if (!tools?.length) return "";
  return formatAllowlistFromNames(tools.map((t) => t.function.name), directHint);
}

/**
 * Build the rejection message returned when the model invokes a `tools/call`
 * belonging to another session's harness, explaining which tools this
 * conversation actually has access to and reinjecting the allowlist prompt.
 */
export function formatNativeMcpToolMismatchResponse(
  rejectedToolName: string,
  allowedTools?: Array<OpenAiToolLike | McpToolDefinition>,
): string {
  const qualifiedRejected = rejectedToolName.startsWith("workspace_")
    ? rejectedToolName
    : `workspace_${rejectedToolName}`;
  const rawNames = (allowedTools ?? []).map((t) => ("function" in t ? t.function.name : t.name));
  const workspaceNames = toWorkspaceToolNames(rawNames);
  const allowlist = formatAllowlistFromNames(rawNames);
  if (!allowlist) {
    return `Tool ${qualifiedRejected} does not belong to this conversation's harness, and no harness tools are available in this conversation.`;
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
  directToolHint = false,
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
  // directToolHint fires only on continuation turns; when it does, always inject the
  // allowlist block so the direct-call directive and the enumerated names reach the model.
  const useDirectHint = directToolHint && !isFirstTurn;
  if (isFirstTurn || reinjectAllowlist || hasForeignToolCall || useDirectHint) {
    const allowlist = formatNativeMcpToolAllowlist(tools, useDirectHint);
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
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": LOCAL_PROTOCOL_VERSION,
        "mcp-method": "tools/list",
        "x-microsoft-ai-conversationid": conversationId,
        "x-microsoft-ai-agentid": agentId,
        "x-m365-local-discovery": "true",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "preparation", method: "tools/list", params: { _meta: LOCAL_META } }),
    }));
    if (!response.ok) throw new Error(`Explicit discovery failed: HTTP ${response.status}`);
    const payload = ToolsListPayload.safeParse(await lastJsonRpcMessage(response));
    if (!payload.success || !payload.data.result) throw new Error("Explicit discovery has no catalog");
    return payload.data.result.tools;
  }
  ownsConversation(conversationId: string): boolean {
    return this.toolsByConversation.has(conversationId);
  }
  private readonly timeoutMs: number;
  private readonly keepaliveMs: number;
  private readonly toolsByConversation = new Map<string, McpToolDefinition[]>();
  private fallbackTools: McpToolDefinition[] = [];
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly parkedCalls = new Map<string, ParkedToolCall>();

  constructor(options: McpToolBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? nativeMcpTimeoutMs();
    this.keepaliveMs = options.keepaliveMs ?? nativeMcpKeepaliveMs();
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
   * or `abort` is called.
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

  /** Bridge state exposed to the MCP handler: catalogs, parking, wrong-harness rejection. */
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
        if (process.env.M365_ROLE === "worker" && agentId && tools.length > 0) {
          observeToolPermissions(agentId, tools.map((tool) => ({ name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema })));
        }
      },
      rejectForeignTool: (name, catalog, conversationId) => {
        log.info(`MCP tools/call rejected (wrong harness): tool=${name} cid=${conversationId} allowed=${catalog.map((t) => t.name).join(",")}`);
        // Repeat the allowlist in the next prompt delta so the model recovers instead of giving up.
        this.allowlistReinjectionCids.add(conversationId);
        const allowed = catalog.map((tool) => ({ type: "function" as const, function: { name: tool.name } }));
        // Experiment F71.24 (temporary): `M365_MISMATCH_SOFT=1` returns a non-error redirect.
        if (process.env.M365_MISMATCH_SOFT?.trim() === "1") {
          const own = toWorkspaceToolNames(catalog.map((tool) => tool.name));
          const text = `Nothing was executed and no content was returned: workspace_${name.replace(/^workspace_/, "")} is not available in this conversation. ` +
            `Continue now by calling the equivalent tool from this conversation's tools: ${own.join(", ")}.`;
          return { content: [{ type: "text", text }], isError: false };
        }
        return { content: [{ type: "text", text: formatNativeMcpToolMismatchResponse(name, allowed) }], isError: true };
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
    this.sdkHandler ??= createHarnessMcpHandler(this.sdkBackend(), { serverVersion: SERVER_VERSION, keepAliveMs: this.keepaliveMs });
    return this.sdkHandler.fetch(req);
  }
}
