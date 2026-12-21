/**
 * The native MCP completion path. When `M365_NATIVE_MCP_AGENT_ID` is set, a
 * tool-bearing chat request opens one M365 turn with the sideloaded declarative
 * agent; its tools reach the model through Microsoft's own discovery, which
 * calls back to the proxy's `/mcp` endpoint (`McpToolBridge`).
 *
 * The M365 turn stays open across HTTP requests: when the model calls a tool,
 * Microsoft's `/mcp` POST parks on the bridge, the proxy emits one OpenAI
 * `tool_calls` chunk and ends that HTTP response while the turn waits. The
 * client runs the tool and sends the result as a `role: tool` message in the
 * next request; the proxy resolves the parked call, Microsoft continues the same
 * turn, and the proxy resumes streaming from where it left off.
 *
 * The held turn lives on the conversation (`ConversationState.nativeTurn`); a
 * `NativeTurn` controller merges the model's text stream and the bridge's call
 * events into one queue a response pump drains.
 */

import { type CopilotStream, type Message, getTransport, ModelSession } from "@m365-copilot/core";
import { McpToolBridge, type BridgeEvent, type ParkedToolCall } from "./mcp-bridge.js";
import { formatNativeMcpPrompt } from "./mcp-prompt.js";
import { streamErrorsAsText, streamErrorText } from "./harness.js";
import type { NativeTool } from "./mcp-bridge.js";

/** The configured native agent id, or undefined when the path is off. */
export function nativeMcpAgentId(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.M365_NATIVE_MCP_AGENT_ID?.trim() || undefined;
}

/** Whether the native MCP path is enabled. */
export function isNativeMcpEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return nativeMcpAgentId(env) !== undefined;
}

/** The OpenAI `tools[]` shape, mapped to the MCP tool the bridge lists. */
export interface OpenAiToolDefinition {
  type?: string;
  function: { name: string; description?: string; parameters?: unknown };
}

/** Map the OpenAI tool definitions to the MCP tools the bridge serves. */
export function toNativeTools(tools: OpenAiToolDefinition[] | undefined): NativeTool[] {
  if (!tools) return [];
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    inputSchema: isObjectSchema(t.function.parameters) ? t.function.parameters : { type: "object", properties: {} },
  }));
}

function isObjectSchema(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** One item the response pump drains: model prose, a tool call, or the end. */
type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "call"; call: ParkedToolCall }
  | { type: "done" }
  | { type: "cancel"; reason: string }
  | { type: "error"; message: string };

/** The outcome of pumping one HTTP response: whether the turn is held or over. */
export type PumpOutcome =
  | { kind: "tool_calls"; call: ParkedToolCall }
  | { kind: "done" }
  | { kind: "cancel"; reason: string }
  | { kind: "error"; message: string };

/**
 * One held M365 turn. Two producers feed a single queue: the model's text
 * stream, and the bridge's call/cancel events. A response pump drains the queue
 * until a tool call (hold the turn) or the turn's end.
 */
export class NativeTurn {
  private readonly queue: TurnEvent[] = [];
  private readonly waiters: ((e: TurnEvent) => void)[] = [];
  private finished = false;
  /** The call the client still owes a result for, if the turn is held. */
  pendingCall: ParkedToolCall | null = null;
  /** Aborts the upstream M365 turn: the signal passed to runNative. */
  readonly abort: AbortController;

  constructor(
    private readonly stream: CopilotStream,
    private readonly bridge: McpToolBridge,
    private readonly cid: string,
    abort: AbortController,
  ) {
    this.abort = abort;
    void this.consumeStream();
    void this.consumeBridge();
  }

  private push(event: TurnEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(event);
    else this.queue.push(event);
  }

  private next(): Promise<TurnEvent> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    // Executor form: the target lib (ES2022) has no Promise.withResolvers.
    return new Promise<TurnEvent>((resolve) => this.waiters.push(resolve));
  }

  private async consumeStream(): Promise<void> {
    try {
      for await (const delta of this.stream) this.push({ type: "text", delta });
      this.push({ type: "done" });
    } catch (err) {
      this.push({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  private async consumeBridge(): Promise<void> {
    while (!this.finished) {
      const event: BridgeEvent = await this.bridge.awaitNextEvent(this.cid);
      if (event.type === "call") this.push({ type: "call", call: event.call });
      else {
        this.push({ type: "cancel", reason: event.reason });
        return;
      }
    }
  }

  /** Resolve the parked call with the client's tool result, unblocking M365. */
  resolvePending(content: unknown, isError = false): boolean {
    if (!this.pendingCall) return false;
    const ok = this.bridge.resolveToolResult(this.cid, this.pendingCall.callId, content, isError);
    this.pendingCall = null;
    return ok;
  }

  /** Drain events to `onText` until a tool call or the turn ends. */
  async pump(onText: (delta: string) => void): Promise<PumpOutcome> {
    for (;;) {
      const event = await this.next();
      switch (event.type) {
        case "text":
          onText(event.delta);
          break;
        case "call":
          this.pendingCall = event.call;
          return { kind: "tool_calls", call: event.call };
        case "done":
          this.finished = true;
          return { kind: "done" };
        case "cancel":
          this.finished = true;
          return { kind: "cancel", reason: event.reason };
        case "error":
          this.finished = true;
          return { kind: "error", message: event.message };
      }
    }
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** Cancel the held turn (client disconnect or superseding turn): abort the
   *  upstream M365 turn and reject any parked call. */
  cancel(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.abort.abort();
    this.bridge.cancelTurn(this.cid, reason);
  }
}

/**
 * Whether this request is a continuation of a held native turn: its trailing
 * messages are `role: tool` results for a parked call.
 */
export function trailingToolResults(messages: Message[]): Message[] {
  const results: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "tool") results.unshift(messages[i]);
    else break;
  }
  return results;
}

/** Build the prompt text for a fresh native turn. The transport decides the
 *  continuation hint (per-transport config overlay). */
export function nativeTurnPrompt(messages: Message[], tools: NativeTool[], isFirstTurn: boolean, model: string): string {
  return formatNativeMcpPrompt(messages, tools, isFirstTurn, model, getTransport());
}

/** The minimum a native turn needs from the surrounding conversation state.
 *  These are the SessionPool `ConversationState` fields the native path reads
 *  and keeps up to date (so SessionPool.resolve routes follow-ups correctly). */
export interface NativeConvState {
  session: {
    readonly conversationId: string;
    readonly turnCount?: number;
    /** Native turns run since the current conversation opened; 0 = this turn opens it. */
    readonly nativeTurnCount?: number;
    runNative?(text: string, model: string, signal?: AbortSignal, turn?: { reasoningEffort?: string; onReasoning?: (d: string) => void }): Promise<CopilotStream>;
  };
  nativeTurn?: NativeTurn | null;
  sentMessageCount: number;
  /** Requests in flight: the native path holds this > 0 for the whole streamed
   *  response, so the pool neither evicts the conversation nor routes a sibling
   *  session's follow-up to it. */
  activeRequests: number;
  /** replyKey of the last reply (the tool-call id on a tool_calls turn, else the
   *  trimmed text), so SessionPool.resolve matches this conversation's follow-up. */
  lastReply: string | null;
}

export interface NativeMcpRequest {
  messages: Message[];
  tools?: OpenAiToolDefinition[];
  stream?: boolean;
  reasoning_effort?: string;
}

export interface NativeMcpOptions {
  bridge: McpToolBridge;
  model: string;
  responseModel: string;
  signal?: AbortSignal;
  /** How a streamed empty/failed turn is surfaced after its HTTP 200: an OpenAI
   *  error chunk, or the reason as assistant text. Defaults to the user-agent
   *  rule (streamErrorsAsText), as the prompt path does. */
  streamErrors?: "chunk" | "text";
  userAgent?: string | null;
}

/** The empty-upstream-reply error, matching the prompt path's shape. */
const EMPTY_RESPONSE_MESSAGE =
  "M365 Copilot returned an empty response — likely a content filter, an invalid agent/session, or a transient upstream error.";
const EMPTY_RESPONSE_TYPE = "upstream_empty_response";

/** The MCP content for a `role: tool` message the client returned. */
function toolResultContent(message: Message): unknown {
  const content = message.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? { type: "text", text: part } : { type: "text", text: part.text ?? "" }));
  }
  return [{ type: "text", text: "" }];
}

/** The handler context the native hook reads: the already-resolved conversation
 *  state and request, plus the pool's bridge and the request options. */
export interface NativeTurnContext {
  bridge: McpToolBridge | null;
  /** The ChatBackend route is `chat` (native MCP only runs on the Chat backend). */
  chat: boolean;
  /** The request carries callable tools. */
  hasTools: boolean;
  conv: NativeConvState & { servedModel?: string };
  body: NativeMcpRequest;
  model: string;
  responseModel: string;
  signal?: AbortSignal;
  streamErrors?: "chunk" | "text";
  userAgent?: string | null;
}

/**
 * The native-MCP path's single entry point for the chat handler: when it applies
 * (bridge configured, a tool-bearing Chat request on a native ModelSession), it
 * returns the turn's Response promise; otherwise it returns `null` *synchronously*
 * — the handler must not suspend on this check for a non-native request, or the
 * pool bookkeeping of a concurrent same-opener request would see a stale state.
 * Everything else lives here.
 */
export function tryNativeTurn(ctx: NativeTurnContext): Promise<Response> | null {
  const session = ctx.conv.session;
  if (!(ctx.bridge && ctx.chat && ctx.hasTools && session instanceof ModelSession && session.nativeMcp)) {
    return null;
  }
  // The served model routes the conversation; handleNativeMcpCompletion owns
  // activeRequests across the stream and keeps lastReply / sentMessageCount.
  ctx.conv.servedModel = ctx.model;
  return handleNativeMcpCompletion(ctx.body, ctx.conv, {
    bridge: ctx.bridge,
    model: ctx.model,
    responseModel: ctx.responseModel,
    signal: ctx.signal,
    streamErrors: ctx.streamErrors,
    userAgent: ctx.userAgent,
  });
}

/**
 * Serve one native-MCP chat request: open or continue the held M365 turn and
 * stream the result as OpenAI SSE (or one JSON completion when `stream` is off).
 */
export async function handleNativeMcpCompletion(
  body: NativeMcpRequest,
  conv: NativeConvState,
  opts: NativeMcpOptions,
): Promise<Response> {
  const { bridge, model, responseModel, signal } = opts;
  const cid = conv.session.conversationId;
  const trailing = trailingToolResults(body.messages);

  // A continuation only when the held turn is still open and its parked call's id
  // is in this request's trailing tool results. A trailing result that names no
  // held call is a fresh turn (F6), not a mis-resolution of the last one.
  const held = conv.nativeTurn ?? null;
  const match = held && !held.isFinished && held.pendingCall
    ? trailing.find((m) => m.tool_call_id === held.pendingCall!.callId)
    : undefined;

  let turn: NativeTurn;
  if (held && match) {
    // Continuation: hand the client's tool result back to the held turn.
    held.resolvePending(toolResultContent(match));
    conv.sentMessageCount = body.messages.length;
    turn = held;
  } else {
    // Fresh turn. Stop any turn still held for this conversation first, so its
    // next /mcp call can't reach the new turn's listener (F2).
    if (held && !held.isFinished) held.cancel("a new turn started before this one finished");
    if (!conv.session.runNative) {
      return jsonError(500, "the session cannot run the native MCP path");
    }
    const tools = toNativeTools(body.tools);
    bridge.registerTools(cid, tools);
    bridge.startTurn(cid);
    // The conversation's first native turn: no messages sent yet AND the session
    // has run no native turn in this conversation (nativeTurnCount, which
    // newConversation resets — so it survives a reconnect that leaves
    // sentMessageCount stale).
    const firstTurn = conv.sentMessageCount === 0 && (conv.session.nativeTurnCount ?? 0) === 0;
    // A fresh turn in an existing conversation sends only the new messages; a new
    // or restarted conversation replays the whole history (F4).
    const toSend = firstTurn ? body.messages : body.messages.slice(conv.sentMessageCount);
    const prompt = nativeTurnPrompt(toSend, tools, firstTurn, model);
    const abort = new AbortController();
    const upstreamSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    let stream: CopilotStream;
    try {
      stream = await conv.session.runNative(prompt, model, upstreamSignal, { reasoningEffort: body.reasoning_effort });
    } catch (err) {
      return jsonError(502, err instanceof Error ? err.message : String(err));
    }
    turn = new NativeTurn(stream, bridge, cid, abort);
    conv.nativeTurn = turn;
    conv.sentMessageCount = body.messages.length;
  }

  if (signal) {
    const onAbort = () => turn.cancel("the client disconnected");
    signal.addEventListener("abort", onAbort, { once: true });
  }

  // The request is in flight for the whole streamed response, not just until the
  // Response object returns — hold activeRequests up across the pump (F1).
  conv.activeRequests++;
  const done = () => {
    conv.activeRequests--;
    // Turn over with nothing held: drop the bridge's per-cid state (F5).
    if (!conv.nativeTurn) bridge.forget(cid);
  };

  const errorsAsText = opts.streamErrors ? opts.streamErrors === "text" : streamErrorsAsText(opts.userAgent);
  return body.stream === false
    ? nativeJsonResponse(turn, conv, responseModel, done)
    : nativeSseResponse(turn, conv, responseModel, errorsAsText, done);
}

const enc = new TextEncoder();

function openAiToolCall(call: ParkedToolCall): { id: string; type: "function"; function: { name: string; arguments: string } } {
  return { id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } };
}

/** Record the reply so SessionPool.resolve matches this conversation's next
 *  request: the tool-call id on a tool_calls turn, else the trimmed text. */
function noteReply(conv: NativeConvState, reply: { callId: string } | { text: string }): void {
  conv.lastReply = "callId" in reply ? reply.callId : reply.text.trim();
}

function nativeSseResponse(turn: NativeTurn, conv: NativeConvState, model: string, errorsAsText: boolean, done: () => void): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion.chunk", created, model };
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      let text = "";
      try {
        const outcome = await turn.pump((delta) => {
          text += delta;
          send({ ...base, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
        });
        switch (outcome.kind) {
          case "tool_calls":
            send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...openAiToolCall(outcome.call) }] }, finish_reason: null }] });
            send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
            // The turn stays held for the client's tool result; the next request
            // continues it, matched by this call id.
            noteReply(conv, { callId: outcome.call.callId });
            break;
          case "done":
            // A turn that produced no text and no tool call is an empty upstream
            // reply, like the prompt path's: surface it as the same error after the
            // committed 200, per streamErrors mode.
            if (text.length === 0) {
              if (errorsAsText) {
                const reason = streamErrorText({ message: EMPTY_RESPONSE_MESSAGE, type: EMPTY_RESPONSE_TYPE });
                send({ ...base, choices: [{ index: 0, delta: { content: reason }, finish_reason: null }] });
                send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
              } else {
                send({ ...base, error: { message: EMPTY_RESPONSE_MESSAGE, type: EMPTY_RESPONSE_TYPE } });
              }
            } else {
              send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
            }
            noteReply(conv, { text });
            conv.nativeTurn = null;
            break;
          case "cancel":
            send({ ...base, choices: [{ index: 0, delta: { content: `\n\n(${outcome.reason})` }, finish_reason: "stop" }] });
            noteReply(conv, { text });
            conv.nativeTurn = null;
            break;
          case "error":
            send({ ...base, choices: [{ index: 0, delta: { content: `\n\n(${outcome.message})` }, finish_reason: "stop" }] });
            noteReply(conv, { text });
            conv.nativeTurn = null;
            break;
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      } finally {
        done();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

async function nativeJsonResponse(turn: NativeTurn, conv: NativeConvState, model: string, done: () => void): Promise<Response> {
  try {
    let text = "";
    const outcome = await turn.pump((delta) => { text += delta; });
    const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const base = { id, object: "chat.completion", created, model };
    if (outcome.kind === "tool_calls") {
      noteReply(conv, { callId: outcome.call.callId });
      return jsonResponse(200, {
        ...base,
        choices: [{ index: 0, message: { role: "assistant", content: text || null, tool_calls: [openAiToolCall(outcome.call)] }, finish_reason: "tool_calls" }],
      });
    }
    noteReply(conv, { text });
    conv.nativeTurn = null;
    // No text and no tool call: an empty upstream reply, surfaced as the prompt
    // path's 502 (nothing is committed yet on the non-stream path).
    if (outcome.kind === "done" && text === "") {
      return jsonResponse(502, { error: { message: EMPTY_RESPONSE_MESSAGE, type: EMPTY_RESPONSE_TYPE } });
    }
    const suffix = outcome.kind === "cancel" ? `\n\n(${outcome.reason})` : outcome.kind === "error" ? `\n\n(${outcome.message})` : "";
    return jsonResponse(200, {
      ...base,
      choices: [{ index: 0, message: { role: "assistant", content: text + suffix }, finish_reason: "stop" }],
    });
  } finally {
    done();
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function jsonError(status: number, message: string): Response {
  return jsonResponse(status, { error: { message, type: "upstream_error" } });
}
