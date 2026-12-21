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

import { type CopilotStream, type Message, nativeModelConfig } from "@m365-copilot/core";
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

  constructor(
    private readonly stream: CopilotStream,
    private readonly bridge: McpToolBridge,
    private readonly cid: string,
  ) {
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

  /** Cancel the held turn (client disconnect). */
  cancel(reason: string): void {
    this.finished = true;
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

/** Build the prompt text for a fresh native turn. */
export function nativeTurnPrompt(messages: Message[], tools: NativeTool[], isFirstTurn: boolean, model: string): string {
  return formatNativeMcpPrompt(messages, tools, isFirstTurn, model);
}

/** Whether a model's follow-up turns get the continuation hint. */
export function nativeContinuationHint(model: string): boolean {
  return nativeModelConfig(model)?.continuationHint ?? false;
}

/** The minimum a native turn needs from the surrounding conversation state. */
export interface NativeConvState {
  session: {
    readonly conversationId: string;
    readonly turnCount?: number;
    runNative?(text: string, model: string, signal?: AbortSignal, turn?: { reasoningEffort?: string; onReasoning?: (d: string) => void }): Promise<CopilotStream>;
  };
  nativeTurn?: NativeTurn | null;
  sentMessageCount: number;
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

  let turn = conv.nativeTurn ?? null;
  if (turn && !turn.isFinished && trailing.length > 0 && turn.pendingCall) {
    // Continuation: hand the client's tool result back to the held turn.
    const match = trailing.find((m) => m.tool_call_id === turn!.pendingCall!.callId) ?? trailing[trailing.length - 1];
    turn.resolvePending(toolResultContent(match));
  } else {
    // Fresh turn.
    if (!conv.session.runNative) {
      return jsonError(500, "the session cannot run the native MCP path");
    }
    const tools = toNativeTools(body.tools);
    bridge.registerTools(cid, tools);
    bridge.startTurn(cid);
    const isFirstTurn = conv.sentMessageCount === 0 && (conv.session.turnCount ?? 0) === 0;
    const prompt = nativeTurnPrompt(body.messages, tools, isFirstTurn, model);
    let stream: CopilotStream;
    try {
      stream = await conv.session.runNative(prompt, model, signal, { reasoningEffort: body.reasoning_effort });
    } catch (err) {
      return jsonError(502, err instanceof Error ? err.message : String(err));
    }
    turn = new NativeTurn(stream, bridge, cid);
    conv.nativeTurn = turn;
    conv.sentMessageCount = body.messages.length;
  }

  if (signal) {
    const onAbort = () => turn?.cancel("the client disconnected");
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const errorsAsText = opts.streamErrors ? opts.streamErrors === "text" : streamErrorsAsText(opts.userAgent);
  return body.stream === false
    ? nativeJsonResponse(turn, conv, responseModel)
    : nativeSseResponse(turn, conv, responseModel, errorsAsText);
}

const enc = new TextEncoder();

function openAiToolCall(call: ParkedToolCall): { id: string; type: "function"; function: { name: string; arguments: string } } {
  return { id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } };
}

function nativeSseResponse(turn: NativeTurn, conv: NativeConvState, model: string, errorsAsText: boolean): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion.chunk", created, model };
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      let streamed = 0;
      const outcome = await turn.pump((delta) => {
        streamed += delta.length;
        send({ ...base, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
      });
      switch (outcome.kind) {
        case "tool_calls":
          send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...openAiToolCall(outcome.call) }] }, finish_reason: null }] });
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          break;
        case "done":
          // A turn that produced no text and no tool call is an empty upstream
          // reply, like the prompt path's: surface it as the same error after the
          // committed 200, per streamErrors mode.
          if (streamed === 0) {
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
          conv.nativeTurn = null;
          break;
        case "cancel":
          send({ ...base, choices: [{ index: 0, delta: { content: `\n\n(${outcome.reason})` }, finish_reason: "stop" }] });
          conv.nativeTurn = null;
          break;
        case "error":
          send({ ...base, choices: [{ index: 0, delta: { content: `\n\n(${outcome.message})` }, finish_reason: "stop" }] });
          conv.nativeTurn = null;
          break;
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

async function nativeJsonResponse(turn: NativeTurn, conv: NativeConvState, model: string): Promise<Response> {
  let text = "";
  const outcome = await turn.pump((delta) => { text += delta; });
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion", created, model };
  if (outcome.kind === "tool_calls") {
    return jsonResponse(200, {
      ...base,
      choices: [{ index: 0, message: { role: "assistant", content: text || null, tool_calls: [openAiToolCall(outcome.call)] }, finish_reason: "tool_calls" }],
    });
  }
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
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function jsonError(status: number, message: string): Response {
  return jsonResponse(status, { error: { message, type: "upstream_error" } });
}
