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

import { readFileSync } from "node:fs";
import { type ClientTools, type CopilotStream, type Message, type NativeTransport, DEFAULT_TURN_CALL_LIMIT, getTransportForModel, nativeSettings, ModelSession, OfficeAgentSession, officeAgentForbiddenCode, createLogger, clearToolFrames, toolFrameCount, envFlag } from "@m365-copilot/core";
import { nativeToolOutcome } from "./resolve-trace.js";
import { McpToolBridge, type BridgeEvent, type ParkedToolCall } from "./mcp-bridge.js";
import { NATIVE_HANDOVER_PLACEHOLDER, NATIVE_HANDOVER_RESULT_PREFIX, NATIVE_MCP_PRIME_MESSAGE, formatNativeMcpPrompt, nativeHandoverNote, nativeToolNamespace, replayDiscoveryApplies } from "./mcp-prompt.js";
import { paidTurnDirective } from "./native-turn-directive.js";
import { streamErrorsAsText, streamErrorText } from "./harness.js";
import { joinInterjections, shouldReleaseOpenTurn, steerResendGraceMs, type SteerState } from "./native-steer.js";
import type { NativeTool } from "./mcp-bridge.js";
import { currentToolRoute } from "./tool-bindings.js";

const log = createLogger("native-mcp");

/** The configured native agent id, or undefined when the path is off. */
export function nativeMcpAgentId(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.M365_NATIVE_MCP_AGENT_ID?.trim() || undefined;
}

/** Whether the native MCP path is enabled. */
export function isNativeMcpEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return nativeMcpAgentId(env) !== undefined;
}

/**
 * Whether tool requests on an Office app's agent that calls a client's tools
 * (Excel's, docs/excel-native-tools.md) take the native path: the tools go in
 * the turn's signal, and the agent's calls of them park on the bridge as
 * `/mcp` calls do. Off unless M365_EXCEL_NATIVE_TOOLS is on.
 */
export function isOfficeNativeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return envFlag("M365_EXCEL_NATIVE_TOOLS", false, env);
}

/**
 * The client's tools as an Office app's agent takes them for a turn: each call
 * parks on the bridge, as a `/mcp` `tools/call` does, and the client's
 * `role: tool` result in a later request answers it.
 */
function bridgedClientTools(bridge: McpToolBridge, cid: string, tools: NativeTool[]): ClientTools {
  return {
    tools,
    call: (call) => {
      bridge.noteTraffic(cid, "call");
      return bridge.parkCall(cid, { callId: call.callId, name: call.name, arguments: call.arguments });
    },
  };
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

/** One item the response pump drains: model prose, its chain of thought, a tool call, or the end. */
type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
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

/** One native turn's chain of thought, fed by the session's `onReasoning`
 *  (ChainOfThoughtComposer's de-duplicated deltas). It counts blocks for the
 *  thinking-block steering rule: one per distinct message id, not per delta (the
 *  model restates one thinking message across many deltas, same id); a delta with
 *  no id is its own block. Unless M365_NO_REASONING=1 it also hands each delta to
 *  the turn's queue, holding those that arrive before the NativeTurn attaches, so
 *  they go out as `reasoning_content` in arrival order. */
export class TurnReasoning {
  blocks = 0;
  private readonly seen = new Set<string>();
  private anon = 0;
  private readonly forward = !envFlag("M365_NO_REASONING");
  private pending: string[] = [];
  private sink: ((delta: string) => void) | null = null;

  readonly onReasoning = (delta: string, messageId?: string): void => {
    const key = messageId ?? `\u0000anon:${this.anon++}`;
    if (!this.seen.has(key)) {
      this.seen.add(key);
      this.blocks++;
    }
    if (!this.forward || !delta) return;
    if (this.sink) this.sink(delta);
    else this.pending.push(delta);
  };

  /** Pass deltas on to `sink`, first the ones that arrived before it. */
  attach(sink: (delta: string) => void): void {
    this.sink = sink;
    for (const delta of this.pending) sink(delta);
    this.pending = [];
  }
}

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
  /** Parked calls the client has resolved so far this turn (steering rule a). */
  toolCallsCompleted = 0;
  /** Tool calls this turn runs before the proxy rolls it over (0 = never). Set
   *  from nativeCallLimit when the turn opens. */
  callLimit = DEFAULT_TURN_CALL_LIMIT;
  /** The client's message count when this turn opened: its own tool calls and
   *  results come after this index in later requests (rollover replay). */
  firstMessageIndex = 0;

  constructor(
    private readonly stream: CopilotStream,
    private readonly bridge: McpToolBridge,
    private readonly cid: string,
    abort: AbortController,
    /** The turn's chain of thought: block counter (steering rule b) and deltas. */
    private readonly reasoning: TurnReasoning = new TurnReasoning(),
  ) {
    this.abort = abort;
    reasoning.attach((delta) => this.push({ type: "reasoning", delta }));
    void this.consumeStream();
    void this.consumeBridge();
  }

  /** How the upstream turn ended, once it has: `Success`, or why it gave no reply. */
  get result(): CopilotStream["result"] {
    return this.stream.result;
  }

  /** Chain-of-thought blocks M365 has emitted this turn (steering rule b). */
  get thinkingBlocks(): number {
    return this.reasoning.blocks;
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
    if (ok) this.toolCallsCompleted++;
    return ok;
  }

  /** Drain events to `onText` / `onReasoning` until a tool call or the turn ends. */
  async pump(onText: (delta: string) => void, onReasoning?: (delta: string) => void): Promise<PumpOutcome> {
    for (;;) {
      const event = await this.next();
      switch (event.type) {
        case "text":
          onText(event.delta);
          break;
        case "reasoning":
          onReasoning?.(event.delta);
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

  /** Log what reached /mcp during this M365 turn next to M365's own tool frames,
   *  so a call the model made that never reached the proxy shows. */
  logEnd(text: string, outcome: string): void {
    const traffic = this.bridge.trafficFor(this.cid);
    const frames = toolFrameCount(this.cid);
    const verdict = nativeToolOutcome({ calls: traffic.calls, frames, text });
    log.info(`native turn end cid=${this.cid} outcome=${outcome} tools/list=${traffic.lists} tools/call=${traffic.calls} m365ToolFrames=${frames} completedCalls=${this.toolCallsCompleted} replyChars=${text.length} tools=${verdict}`);
    clearToolFrames(this.cid);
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

/** Build the prompt text for a fresh native turn. The model's transport
 *  (`getTransportForModel`, matching `nativeTurnRouting`) decides the
 *  continuation hint (per-transport config overlay); a paid/metered model gets
 *  the turn-budget directive when M365_PAID_TURN_PROMPT is on (off by default). */
export function nativeTurnPrompt(messages: Message[], tools: NativeTool[], isFirstTurn: boolean, model: string, alwaysHint = false, replayDiscovery = false, history?: Message[], rolloverAt = 0): string {
  const base = formatNativeMcpPrompt(messages, tools, isFirstTurn, model, getTransportForModel(model), alwaysHint, replayDiscovery, history ?? messages, rolloverAt);
  const directive = paidTurnDirective(model, tools);
  const prompt = directive ? `${base}\n\n${directive}` : base;
  const extra = experimentAgentInstructions();
  return extra ? `# Copilot Harness's Instructions:\n${extra}\n\n${prompt}` : prompt;
}

/** Test-only (agent-instructions experiment): the text of
 *  M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE, read per turn so arms switch without a
 *  restart. It emulates the declarative agent's `instructions` slot in the prompt. */
export function experimentAgentInstructions(env: Record<string, string | undefined> = process.env): string | undefined {
  const file = env.M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE?.trim();
  if (!file) return undefined;
  return readFileSync(file, "utf8").trim() || undefined;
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
    runNative?(text: string, model: string, signal?: AbortSignal, turn?: { reasoningEffort?: string; onReasoning?: (d: string, messageId?: string) => void; clientTools?: ClientTools }): Promise<CopilotStream>;
  };
  /** The turns go to an Office app's agent, which calls the client's tools over its own session
   *  (isOfficeNativeEnabled): no discovery sentence, no rollover, no cap backstop. */
  officeNative?: boolean;
  nativeTurn?: NativeTurn | null;
  sentMessageCount: number;
  /** Requests in flight: the native path holds this > 0 for the whole streamed
   *  response, so the pool neither evicts the conversation nor routes a sibling
   *  session's follow-up to it. */
  activeRequests: number;
  /** replyKey of the last reply (the tool-call id on a tool_calls turn, else the
   *  trimmed text), so SessionPool.resolve matches this conversation's follow-up. */
  lastReply: string | null;
  /** Why SessionPool.resolve opened this conversation (resolve-trace.ts). */
  freshReason?: string;
  /** Steering: queued interjection messages held on the open turn, released only
   *  at a boundary (native-steer.ts). Undefined/empty when none are queued. */
  heldInterjections?: Message[];
  /** The snapshot taken when the first interjection was queued; null when none. */
  steer?: SteerState | null;
  /** After a client abort of a held turn, the pending grace-window cancel: a
   *  resend for this cid within the window clears it and keeps the parked call
   *  alive (abort+resend steering, step 2). */
  awaitingResend?: { clear: () => void } | null;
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

/** A whole, non-negative env value, or undefined when unset or invalid. */
function envCallLimit(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/**
 * How many tool calls a native turn runs before the proxy rolls it over to a
 * fresh turn on the same M365 thread: one under the point where M365 stops
 * serving tool calls in that turn. Later calls come back empty to the model
 * without reaching /mcp, and the model then gives up or ends the turn.
 *
 * The cut-off depends on the model and the transport (config/native-models.json
 * `turnCallLimit` / `firstTurnCallLimit`): 100 by default, 20 on every Chathub
 * turn for Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol, and 20 on
 * the first StreamHub turn for claude-auto and Sonnet 5.5 (Dec 24). A
 * rolled-over turn isn't a first turn. M365_NATIVE_TURN_CALL_LIMIT and
 * M365_NATIVE_FIRST_TURN_CALL_LIMIT override the config for every model; 0
 * turns the rollover off.
 */
export function nativeCallLimit(
  model: string,
  transport: NativeTransport,
  firstTurn: boolean,
  env: Record<string, string | undefined> = process.env,
): number {
  const settings = nativeSettings(model, transport);
  const turnLimit = envCallLimit(env.M365_NATIVE_TURN_CALL_LIMIT) ?? settings.turnCallLimit;
  if (!firstTurn) return turnLimit;
  // An env turn limit with no env first-turn limit still caps the first turn,
  // so the first turn never runs further than the others.
  const firstLimit = envCallLimit(env.M365_NATIVE_FIRST_TURN_CALL_LIMIT) ?? settings.firstTurnCallLimit;
  return turnLimit > 0 && firstLimit > 0 ? Math.min(turnLimit, firstLimit) : firstLimit || turnLimit;
}

/** The per-turn tool-call counts at which M365 has been seen to stop serving
 *  tool calls (Dec 23–24): 20 (Chathub, and some first StreamHub turns) and 100. */
export const M365_TURN_CALL_CUTOFFS: readonly number[] = [20, 100];

/**
 * Whether a turn that ended on its own was most likely cut off by M365 rather
 * than finished: it completed exactly one of M365's cut-off counts. With a
 * correct `turnCallLimit` the proxy rolls over first and a turn never gets
 * there, so this only fires for a model with no or a wrong limit.
 * M365_NATIVE_CAP_BACKSTOP=0 turns it off.
 */
export function turnHitCallCutoff(completedCalls: number, env: Record<string, string | undefined> = process.env): boolean {
  if (!envFlag("M365_NATIVE_CAP_BACKSTOP", true, env)) return false;
  return M365_TURN_CALL_CUTOFFS.includes(completedCalls);
}

/** The message that opens the backstop's continuation turn. Descriptive and
 *  soft (disengage guard): no imperatives, no upper case. */
export function capContinuationMessage(completedCalls: number): string {
  return `The previous turn reached M365's limit of ${completedCalls} tool calls in one turn, so the tool calls after that returned no result and did not run. That was a per-turn limit, not lost or broken tools: the same tools work again in this turn, and the task carries on from where it stopped rather than being given up.`;
}

/**
 * The tool results a rolled-over turn sends again: every `role: tool` message the
 * held turn produced before its last call, newest kept first within
 * M365_NATIVE_ROLLOVER_REPLAY_CHARS (default 60000; 0 turns the replay off).
 *
 * Why: after a rollover on StreamHub, claude-auto re-read 18–19 of the 19 files
 * the cut-short turn had already read (Dec 25, n=3), as if that turn's results
 * were gone; the M365 turn the proxy cancels seems to keep its prompt but not
 * its tool results. Sending them again lets the new turn carry on.
 */
export function rolloverReplay(
  messages: Message[],
  fromIndex: number,
  lastIndex: number,
  env: Record<string, string | undefined> = process.env,
): Message[] {
  const raw = env.M365_NATIVE_ROLLOVER_REPLAY_CHARS;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  const budget = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 60_000;
  if (budget === 0) return [];
  const ns = nativeToolNamespace();
  const nameOf = (id: string | undefined): string | undefined => {
    for (const m of messages) {
      const tc = m.role === "assistant" ? m.tool_calls?.find((c) => c.id === id) : undefined;
      if (tc) return `${ns}_${tc.function.name}`;
    }
    return undefined;
  };
  const results = messages.slice(Math.max(0, fromIndex), lastIndex).filter((m) => m.role === "tool");
  const kept: Message[] = [];
  let used = 0;
  for (let i = results.length - 1; i >= 0; i--) {
    const m = results[i];
    const size = typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length;
    if (used + size > budget) break;
    used += size;
    kept.unshift({ ...m, name: m.name ?? nameOf(m.tool_call_id) });
  }
  return kept;
}

/**
 * Whether a new M365 conversation gets a priming turn: the model's
 * `firstTurnStrategy` is `prime` and its first turn is cut off sooner than its
 * later ones (`firstTurnCallLimit` below `turnCallLimit` for this transport).
 * Shipped: claude-auto on StreamHub, which spends no turn budget; Sonnet 5.5
 * there keeps `rollover`. M365_NATIVE_PRIME_FIRST_TURN=0 turns it off, =1
 * primes every model.
 *
 * Why priming and not an early rollover: a first turn rolled over early loses
 * its tool results (claude-auto re-read 18–19 of 19 files, Dec 25, n=5), and a
 * first turn left to run into the cut-off leaves the model to decide what to do
 * with empty results. After a tool-free first turn, claude-auto's second turn
 * ran 40 of 40 calls (n=2). The cost is one extra M365 turn per conversation.
 */
export function nativePrimeApplies(model: string, transport: NativeTransport, env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.M365_NATIVE_PRIME_FIRST_TURN?.trim();
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  const s = nativeSettings(model, transport);
  return s.firstTurnStrategy === "prime" && s.firstTurnCallLimit > 0 && (s.turnCallLimit === 0 || s.firstTurnCallLimit < s.turnCallLimit);
}

/** How long the priming turn may take before the real request goes ahead anyway. */
const PRIME_TIMEOUT_MS = 90_000;

/**
 * Run the priming turn and drain it. Its reply is discarded. Returns whether it
 * ran; on any failure the real request goes ahead unprimed (its first-turn
 * limit then applies), so priming can never block a request.
 */
async function primeNativeThread(
  runNative: NonNullable<NativeConvState["session"]["runNative"]>,
  model: string,
  cid: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(PRIME_TIMEOUT_MS);
  try {
    const stream = await runNative(NATIVE_MCP_PRIME_MESSAGE, model, signal ? AbortSignal.any([signal, timeout]) : timeout);
    let chars = 0;
    for await (const delta of stream) chars += delta.length;
    log.info(`native prime cid=${cid} ok replyChars=${chars} ms=${Date.now() - started}`);
    return true;
  } catch (err) {
    log.info(`native prime cid=${cid} failed (${err instanceof Error ? err.message : String(err)}); sending the request unprimed`);
    return false;
  }
}

/** What a rolled-over turn's last call returns inside the old turn; the real
 *  result goes in the next turn's message. Soft wording (disengage guard). */
export const ROLLOVER_PLACEHOLDER = "The result of this call is in the next message.";

/** The empty-upstream-reply error, matching the prompt path's shape. */
const EMPTY_RESPONSE_MESSAGE =
  "M365 Copilot returned an empty response — likely a content filter, an invalid agent/session, or a transient upstream error.";
const EMPTY_RESPONSE_TYPE = "upstream_empty_response";

/**
 * The error for a native turn that ended with no text and no tool call: what its
 * result says, when it says more than `Success` (an Office app's agent refusing the
 * account a model, a throttle, a used-up allowance), else the generic empty reply.
 */
function emptyTurnError(turn: NativeTurn): { status: number; error: { message: string; type: string; code?: string } } {
  const r = turn.result;
  if (!r || r.value === "Success") return { status: 502, error: { message: EMPTY_RESPONSE_MESSAGE, type: EMPTY_RESPONSE_TYPE } };
  const what = `${r.value}${r.errorCode ? `, ${r.errorCode}` : ""}`;
  const message = r.message ? `${r.message} (${what})` : `M365 Copilot ended the turn without a reply (${what}).`;
  if (r.value === "Forbidden") return { status: 403, error: { message, type: "permission_error", code: officeAgentForbiddenCode(r.errorCode), ...(r.errorCode ? { param: r.errorCode } : {}) } };
  if (r.value === "Throttled" || r.value === "OutOfCredits") return { status: 429, error: { message, type: "rate_limit_error", ...(r.errorCode ? { code: r.errorCode } : {}) } };
  return { status: 502, error: { message, type: "upstream_error", ...(r.errorCode ? { code: r.errorCode } : {}) } };
}

/**
 * Find the held call's tool result anywhere in a request's messages (not only a
 * strict trailing-tool run), so a trailing `user` interjection after it does not
 * hide the continuation. Returns the result message and its index.
 */
export function findHeldToolResult(messages: Message[], callId: string): { index: number; message: Message } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "tool" && messages[i].tool_call_id === callId) return { index: i, message: messages[i] };
  }
  return undefined;
}

/** The trailing `user` interjection messages after a given index. */
export function trailingUserInterjections(messages: Message[], afterIndex: number): Message[] {
  return messages.slice(afterIndex + 1).filter((m) => m.role === "user");
}

/** The trailing *run* of `user` messages (the resend's new delta): the last
 *  contiguous block of `user` messages at the end of the request. */
export function trailingUserRun(messages: Message[]): Message[] {
  const run: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") run.unshift(messages[i]);
    else break;
  }
  return run;
}

/** The descriptive prefix on a folded-in interjection (steering). Exported for
 *  the disengage-gate wording guard. */
export const STEER_INTERJECTION_PREFIX = "The user sent this message while the tool was running:";

/** Fold a released interjection into a tool result's content: the model reads the
 *  tool's real result, then the user's steering note, in one continuation. */
export function appendInterjection(content: unknown, interjections: Message[]): unknown {
  const note = joinInterjections(interjections);
  if (!note) return content;
  const steer = { type: "text", text: `${STEER_INTERJECTION_PREFIX}\n${note}` };
  return Array.isArray(content) ? [...content, steer] : [{ type: "text", text: String(content ?? "") }, steer];
}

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
  const chatNative = ctx.chat && session instanceof ModelSession && session.nativeMcp;
  const officeNative = !ctx.chat && isOfficeNativeEnabled() && session instanceof OfficeAgentSession && session.takesClientToolsFor(ctx.model);
  if (!(ctx.bridge && ctx.hasTools && (chatNative || officeNative))) {
    return null;
  }
  ctx.conv.officeNative = officeNative;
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
  const toolRoute = currentToolRoute();

  // A resend arrived within the grace window after a client abort: keep the held
  // turn alive (clear the pending cancel). The branches below then either resolve
  // its parked call (a real tool result came) or treat the request as an
  // abort+resend interjection. `wasAwaitingResend` gates the abort+resend branch
  // so a genuinely fresh request isn't mistaken for one.
  const wasAwaitingResend = !!conv.awaitingResend;
  if (conv.awaitingResend) {
    conv.awaitingResend.clear();
    conv.awaitingResend = null;
  }

  // A continuation when the held turn is still open and its parked call's id
  // appears as a tool result ANYWHERE in this request's messages — even when a
  // `user` interjection trails it (steering). A request that names no held call
  // is a fresh turn (F6), not a mis-resolution of the last one.
  const held = conv.nativeTurn ?? null;
  const toolMatch = held && !held.isFinished && held.pendingCall
    ? findHeldToolResult(body.messages, held.pendingCall.callId)
    : undefined;

  // Abort+resend shape: the held turn is still parked, this request has no tool
  // result for the parked call but does carry a trailing `user` interjection.
  // Keep the parked call alive, queue the interjection, and resume the held turn
  // by resolving the parked call with a synthetic "continue" result (step 2) —
  // never a bare-interjection fresh turn.
  const resendInterjections = wasAwaitingResend && held && !held.isFinished && held.pendingCall && !toolMatch
    ? trailingUserRun(body.messages)
    : [];

  // The held turn is near M365's per-turn tool-call cap: hand this result to a
  // fresh turn on the same thread instead of the held one (nativeTurnCallLimit).
  const callLimit = held?.callLimit ?? 0;
  const rollover = !!(held && toolMatch && held.pendingCall && callLimit > 0 && held.toolCallsCompleted + 1 >= callLimit);
  let rolloverNotice: string | undefined;

  let turn: NativeTurn;
  if (held && !toolMatch && resendInterjections.length > 0 && held.pendingCall) {
    conv.heldInterjections = [...(conv.heldInterjections ?? []), ...resendInterjections];
    conv.steer ??= { queuedAt: Date.now(), toolCallsAtQueue: held.toolCallsCompleted, thinkingAtQueue: held.thinkingBlocks };
    // Resolve the parked call so M365 resumes; fold the interjection in when it is
    // due for release, else a minimal "continue" so the turn keeps running.
    const base = [{ type: "text", text: "(the tool call was superseded by a new user message; continue)" }];
    const content = appendInterjection(base, conv.heldInterjections!);
    conv.heldInterjections = [];
    conv.steer = null;
    held.resolvePending(content);
    conv.sentMessageCount = body.messages.length;
    turn = held;
  } else if (held && toolMatch && !rollover) {
    // Queue any trailing `user` interjection(s) after the tool result; they are
    // held and released only at a boundary (never sent as a bare turn).
    const interjections = trailingUserInterjections(body.messages, toolMatch.index);
    if (interjections.length > 0) {
      conv.heldInterjections = [...(conv.heldInterjections ?? []), ...interjections];
      conv.steer ??= { queuedAt: Date.now(), toolCallsAtQueue: held.toolCallsCompleted, thinkingAtQueue: held.thinkingBlocks };
    }
    // Continuation: hand the client's tool result back to the held turn. When a
    // queued interjection is due for release, fold it into this tool result
    // (delivered at the tool-call boundary; rules a/b/d). Otherwise keep holding.
    // This tool result is itself a completion, so count it toward rule (a).
    let content = toolResultContent(toolMatch.message);
    if ((conv.heldInterjections?.length ?? 0) > 0 && conv.steer) {
      const counters = { toolCallsCompleted: held.toolCallsCompleted + 1, thinkingBlocks: held.thinkingBlocks };
      if (shouldReleaseOpenTurn(conv.steer, counters, Date.now())) {
        content = appendInterjection(content, conv.heldInterjections!);
        conv.heldInterjections = [];
        conv.steer = null;
      }
    }
    held.resolvePending(content);
    conv.sentMessageCount = body.messages.length;
    turn = held;
  } else {
    // Rollover: the parked call gets a placeholder (not an error, which the model
    // could read as a failure and run again), and its real result plus any
    // trailing interjections open the fresh turn below.
    let rolled: Message[] | null = null;
    if (rollover && held && toolMatch && held.pendingCall) {
      const call = held.pendingCall;
      // With the handover note on, both sides of the rollover carry its marker:
      // the placeholder here and the real result that opens the next turn.
      const marked = nativeHandoverNote(callLimit, model, getTransportForModel(model)) !== null;
      held.resolvePending([{ type: "text", text: marked ? NATIVE_HANDOVER_PLACEHOLDER : ROLLOVER_PLACEHOLDER }]);
      const earlier = rolloverReplay(body.messages, held.firstMessageIndex, toolMatch.index);
      const result: Message = { ...toolMatch.message, name: `${nativeToolNamespace()}_${call.name}` };
      if (marked) {
        const output = typeof result.content === "string"
          ? result.content
          : Array.isArray(result.content) ? result.content.map((p) => (typeof p === "string" ? p : p.text ?? "")).join("") : "";
        result.content = `${NATIVE_HANDOVER_RESULT_PREFIX}\n${output}`;
      }
      rolled = [...earlier, result, ...trailingUserInterjections(body.messages, toolMatch.index)];
      rolloverNotice = `Started a fresh M365 turn after ${held.toolCallsCompleted} tool calls in one turn (M365 stops tool calls at ${callLimit + 1} in this turn)${earlier.length ? `, replaying ${earlier.length} earlier results` : ""}.`;
    }
    // Fresh turn. Stop any turn still held for this conversation first, so its
    // next /mcp call can't reach the new turn's listener (F2).
    if (held && !held.isFinished) held.cancel(rolled ? "rolled over to a fresh turn" : "a new turn started before this one finished");
    if (!conv.session.runNative) {
      return jsonError(500, "the session cannot run the native MCP path");
    }
    // A cancelled held turn may have left queued interjections (steer state). Carry
    // them into this fresh turn's messages so the steering isn't lost, then clear
    // the held state (endNativeTurn) so it can't replay after a later, unrelated
    // answer.
    const carried = conv.heldInterjections ?? [];
    endNativeTurn(conv);
    const tools = toNativeTools(body.tools);
    bridge.registerTools(cid, tools, toolRoute);
    bridge.startTurn(cid);
    clearToolFrames(cid);
    // The conversation's first native turn: no messages sent yet AND the session
    // has run no native turn in this conversation (nativeTurnCount, which
    // newConversation resets — so it survives a reconnect that leaves
    // sentMessageCount stale).
    const firstTurn = !rolled && conv.sentMessageCount === 0 && (conv.session.nativeTurnCount ?? 0) === 0;
    // A fresh turn in an existing conversation sends only the new messages; a new
    // or restarted conversation replays the whole history (F4). Carried
    // interjections are prepended so the model reads them this turn. A rolled-over
    // turn sends the held call's result, with the continuation sentence always.
    const toSend = [...carried, ...(rolled ?? (firstTurn ? body.messages : body.messages.slice(conv.sentMessageCount)))];
    const transport = getTransportForModel(model);
    const office = !!conv.officeNative;
    // Priming: a new M365 conversation whose first turn M365 cuts off sooner
    // gets a short tool-free turn first, so the real request runs as the
    // thread's second turn under the normal limit.
    const primed = !office && firstTurn && nativePrimeApplies(model, transport) && await primeNativeThread(conv.session.runNative.bind(conv.session), model, cid, signal);
    if (primed) {
      bridge.startTurn(cid);
      clearToolFrames(cid);
    }
    const continuationHint = !firstTurn && (!!rolled || nativeSettings(model, transport).continuationHint);
    const replayDiscovery = replayDiscoveryApplies(firstTurn, conv.freshReason);
    // A rolled-over turn's replayed results name their calls from the client's
    // request (path / command attributes), which holds the assistant tool calls.
    // An Office app's agent ran 200 calls in one turn (docs/hypotheses.md §87): no rollover.
    const turnCallLimit = office ? 0 : nativeCallLimit(model, transport, firstTurn && !primed);
    // An Office app's agent gives the model the tools itself, under their own names: its
    // first turn says only that the task's files are reached through them (mcp-prompt.ts).
    const prompt = office
      ? formatNativeMcpPrompt(toSend, tools, firstTurn, model, transport, false, false, body.messages, 0, true)
      : nativeTurnPrompt(toSend, tools, firstTurn, model, !!rolled, replayDiscovery, rolled ? [...toSend, ...body.messages] : undefined, turnCallLimit);
    log.info(`native turn start cid=${cid} turn=${conv.session.nativeTurnCount ?? 0} isFirst=${firstTurn}${primed ? " primed" : ""} fresh=${firstTurn ? conv.freshReason ?? "unknown" : "no"} transport=${office ? "office" : transport} callLimit=${turnCallLimit} discoverySentence=${firstTurn ? (office ? "office" : "injected") : "no"} continuationHint=${continuationHint ? "on" : "off"} replayDiscovery=${replayDiscovery ? "on" : "off"} tools=${tools.length} sending=${toSend.length}/${body.messages.length}${rolled ? " rollover" : ""}${carried.length ? ` carried=${carried.length}` : ""}`);
    const abort = new AbortController();
    const upstreamSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    // The chain of thought: streamed as reasoning_content and counted for the
    // thinking-block release rule (steering rule b).
    const reasoning = new TurnReasoning();
    let stream: CopilotStream;
    try {
      stream = await conv.session.runNative(prompt, model, upstreamSignal, {
        reasoningEffort: body.reasoning_effort,
        onReasoning: reasoning.onReasoning,
        ...(office ? { clientTools: bridgedClientTools(bridge, cid, tools) } : {}),
      });
    } catch (err) {
      return jsonError(502, err instanceof Error ? err.message : String(err));
    }
    turn = new NativeTurn(stream, bridge, cid, abort, reasoning);
    turn.callLimit = turnCallLimit;
    turn.firstMessageIndex = body.messages.length;
    conv.nativeTurn = turn;
    conv.sentMessageCount = body.messages.length;
  }

  // The client-abort handler for a turn `t`: a parked call gets a grace window for
  // omp's abort+resend (step 2); otherwise cancel and forget (step 4). Built per
  // turn so a sub-turn (rule c) gets the same grace handling, not a bare cancel.
  const makeOnAbort = (t: NativeTurn) => () => {
    const graceMs = steerResendGraceMs();
    const parked = conv.nativeTurn === t && !t.isFinished && !!t.pendingCall;
    if (parked && graceMs > 0) {
      const timer = setTimeout(() => {
        conv.awaitingResend = null;
        t.cancel("the client disconnected (no resend within the grace window)");
        if (conv.nativeTurn === t) endNativeTurn(conv);
        bridge.forget(cid);
      }, graceMs);
      (timer as { unref?: () => void }).unref?.();
      conv.awaitingResend = { clear: () => clearTimeout(timer) };
      return;
    }
    // No parked call (nothing to resume) or grace disabled: cancel now (step 4).
    t.cancel("the client disconnected");
    if (conv.nativeTurn === t) endNativeTurn(conv);
    bridge.forget(cid);
  };
  if (signal) signal.addEventListener("abort", makeOnAbort(turn), { once: true });

  // The request is in flight for the whole streamed response, not just until the
  // Response object returns — hold activeRequests up across the pump (F1).
  conv.activeRequests++;
  const done = () => {
    conv.activeRequests--;
    // Turn over with nothing held: drop the bridge's per-cid state (F5).
    if (!conv.nativeTurn) bridge.forget(cid);
  };

  // Steering rule c: when a turn ends with a queued interjection, open a sub-turn
  // for it — the interjection PLUS the just-finished answer as context, so it is
  // never a bare imperative — and keep streaming it on the same SSE. Returns the
  // new NativeTurn, or null when the session can't run (then the turn just ends).
  const openSubTurn: SubTurnOpener = async (finishedAnswer: string, continuation?: string) => {
    // A continuation (cap backstop) goes in place of steering interjections;
    // any interjection still queued rides along after it.
    const interjections = conv.heldInterjections ?? [];
    if ((interjections.length === 0 && !continuation) || !conv.session.runNative) return null;
    conv.heldInterjections = [];
    conv.steer = null;
    const tools = toNativeTools(body.tools);
    bridge.startTurn(cid);
    clearToolFrames(cid);
    const subMessages: Message[] = [
      { role: "assistant", content: finishedAnswer },
      ...(continuation ? [{ role: "user", content: continuation } as Message] : []),
      ...interjections,
    ];
    // A backstop turn always says the tools stay available, like a rollover.
    const office = !!conv.officeNative;
    const prompt = office
      ? formatNativeMcpPrompt(subMessages, tools, false, model, getTransportForModel(model), false, false, body.messages, 0, true)
      : nativeTurnPrompt(subMessages, tools, false, model, !!continuation);
    log.info(`native sub-turn start cid=${cid} reason=${continuation ? "cap-backstop" : "steer"} interjections=${interjections.length}`);
    const subAbort = new AbortController();
    const subSignal = signal ? AbortSignal.any([signal, subAbort.signal]) : subAbort.signal;
    const reasoning = new TurnReasoning();
    let stream: CopilotStream;
    try {
      stream = await conv.session.runNative(prompt, model, subSignal, {
        reasoningEffort: body.reasoning_effort,
        onReasoning: reasoning.onReasoning,
        ...(office ? { clientTools: bridgedClientTools(bridge, cid, tools) } : {}),
      });
    } catch {
      return null;
    }
    const sub = new NativeTurn(stream, bridge, cid, subAbort, reasoning);
    sub.callLimit = office ? 0 : nativeCallLimit(model, getTransportForModel(model), false);
    conv.nativeTurn = sub;
    if (signal) signal.addEventListener("abort", makeOnAbort(sub), { once: true });
    return sub;
  };

  const errorsAsText = opts.streamErrors ? opts.streamErrors === "text" : streamErrorsAsText(opts.userAgent);
  // No profile was free for this tool list (profile-registry resolveNative): say
  // so as a `[m365-proxy]` reasoning line, which no endpoint sends back to the model.
  const notices = [toolRoute?.notice, rolloverNotice].filter((n): n is string => !!n);
  const status = notices.length ? notices.map((n) => `[m365-proxy] ${n}`).join("\n") : undefined;
  return body.stream === false
    ? nativeJsonResponse(turn, conv, responseModel, done, openSubTurn, status)
    : nativeSseResponse(turn, conv, responseModel, errorsAsText, done, openSubTurn, status);
}

/** Opens a sub-turn for a released interjection (steering rule c). The argument
 *  is the just-finished assistant answer, carried as context. */
type SubTurnOpener = (finishedAnswer: string, continuation?: string) => Promise<NativeTurn | null>;

const enc = new TextEncoder();

/** A response's `reasoning_content`: the `[m365-proxy]` status, then each turn's
 *  chain of thought, a blank line between turns. `add` returns the piece to send.
 *  A held turn's continuation can start with the composer's blank line between
 *  thinking messages; a response doesn't. */
function reasoningCollector(status?: string): { add: (delta: string) => string; newTurn: () => void; readonly text: string } {
  let text = status ?? "";
  let fresh = true;
  return {
    add(delta) {
      if (fresh) delta = delta.replace(/^\n+/, "");
      const piece = fresh && text ? `\n\n${delta}` : delta;
      fresh = false;
      text += piece;
      return piece;
    },
    newTurn() { fresh = true; },
    get text() { return text; },
  };
}

function openAiToolCall(call: ParkedToolCall): { id: string; type: "function"; function: { name: string; arguments: string } } {
  return { id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } };
}

/** Record the reply so SessionPool.resolve matches this conversation's next
 *  request: the tool-call id on a tool_calls turn, else the trimmed text. */
function noteReply(conv: NativeConvState, reply: { callId: string } | { text: string }): void {
  conv.lastReply = "callId" in reply ? reply.callId : reply.text.trim();
}

/** The native turn is over: drop it and any held steering state. */
function endNativeTurn(conv: NativeConvState): void {
  conv.nativeTurn = null;
  conv.heldInterjections = [];
  conv.steer = null;
}

function nativeSseResponse(turn: NativeTurn, conv: NativeConvState, model: string, errorsAsText: boolean, done: () => void, openSubTurn: SubTurnOpener, status?: string): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion.chunk", created, model };
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      if (status) send({ ...base, choices: [{ index: 0, delta: { reasoning_content: status }, finish_reason: null }] });
      const reasoning = reasoningCollector(status);
      const onReasoning = (delta: string) => {
        send({ ...base, choices: [{ index: 0, delta: { reasoning_content: reasoning.add(delta) }, finish_reason: null }] });
      };
      let current: NativeTurn = turn;
      // Whether any sub-turn on this SSE has streamed content. Once something has
      // been sent, a later empty sub-turn is a normal end (finish_reason stop),
      // not an empty-upstream-reply error.
      let streamedAny = false;
      // The cap backstop opens at most one continuation turn per response.
      let backstopUsed = false;
      try {
        // One or more turns stream onto this single SSE: the held turn, then, when
        // it ends with a queued interjection, a sub-turn for the interjection.
        for (;;) {
          let text = "";
          reasoning.newTurn();
          const outcome = await current.pump((delta) => {
            text += delta;
            streamedAny = true;
            send({ ...base, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
          }, onReasoning);
          if (outcome.kind !== "tool_calls") current.logEnd(text, outcome.kind);
          const capped = current.toolCallsCompleted;
          if (outcome.kind === "tool_calls") {
            send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...openAiToolCall(outcome.call) }] }, finish_reason: null }] });
            send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
            // The turn stays held for the client's tool result; the next request
            // continues it, matched by this call id.
            noteReply(conv, { callId: outcome.call.callId });
            break;
          }
          if (outcome.kind === "done" && !backstopUsed && !conv.officeNative && turnHitCallCutoff(capped)) {
            // M365 cut the turn off (no or a wrong turnCallLimit for this model):
            // carry on in a continuation turn on the same SSE, once per response.
            // Checked before the empty-reply case: a cut-off turn often ends with
            // no text at all (GPT-6.1 Sol at 100).
            backstopUsed = true;
            noteReply(conv, { text });
            const sub = await openSubTurn(text, capContinuationMessage(capped));
            if (sub) {
              send({ ...base, choices: [{ index: 0, delta: { reasoning_content: reasoning.add(`[m365-proxy] M365 stopped tool calls after ${capped} in one turn; continuing in a fresh turn.`) }, finish_reason: null }] });
              current = sub;
              continue;
            }
          }
          if (outcome.kind === "done" && text.length === 0 && !streamedAny && (conv.heldInterjections?.length ?? 0) === 0) {
            // A turn that produced no text and no tool call is an empty upstream
            // reply, like the prompt path's: surface it per streamErrors mode. Only
            // when nothing streamed on this SSE at all — an empty sub-turn after a
            // streamed answer just ends normally below.
            const { error } = emptyTurnError(current);
            if (errorsAsText) {
              const reason = streamErrorText(error);
              send({ ...base, choices: [{ index: 0, delta: { content: reason }, finish_reason: null }] });
              send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
            } else {
              send({ ...base, error });
            }
            noteReply(conv, { text });
            endNativeTurn(conv);
            break;
          }
          if (outcome.kind === "done" && (conv.heldInterjections?.length ?? 0) > 0) {
            // Steering rule c: the turn ended with a queued interjection. Open a
            // sub-turn for it (interjection + this answer as context) and keep
            // streaming on the same SSE — one continuous response.
            noteReply(conv, { text });
            const sub = await openSubTurn(text);
            if (sub) { current = sub; continue; }
            // Could not open a sub-turn: end here.
            send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
            endNativeTurn(conv);
            break;
          }
          // done / cancel / error with nothing held: finish this response.
          const suffix = outcome.kind === "cancel" ? `\n\n(${outcome.reason})` : outcome.kind === "error" ? `\n\n(${outcome.message})` : "";
          if (suffix) send({ ...base, choices: [{ index: 0, delta: { content: suffix }, finish_reason: "stop" }] });
          else send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          noteReply(conv, { text });
          endNativeTurn(conv);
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

async function nativeJsonResponse(turn: NativeTurn, conv: NativeConvState, model: string, done: () => void, openSubTurn: SubTurnOpener, status?: string): Promise<Response> {
  try {
    const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const base = { id, object: "chat.completion", created, model };
    let current: NativeTurn = turn;
    let all = "";
    let backstopUsed = false;
    const reasoning = reasoningCollector(status);
    const onReasoning = (delta: string) => { reasoning.add(delta); };
    for (;;) {
      let text = "";
      reasoning.newTurn();
      const outcome = await current.pump((delta) => { text += delta; }, onReasoning);
      if (outcome.kind !== "tool_calls") current.logEnd(text, outcome.kind);
      const reasoningField = reasoning.text ? { reasoning_content: reasoning.text } : {};
      if (outcome.kind === "tool_calls") {
        noteReply(conv, { callId: outcome.call.callId });
        return jsonResponse(200, {
          ...base,
          choices: [{ index: 0, message: { role: "assistant", content: (all + text) || null, ...reasoningField, tool_calls: [openAiToolCall(outcome.call)] }, finish_reason: "tool_calls" }],
        });
      }
      if (outcome.kind === "done" && (conv.heldInterjections?.length ?? 0) > 0) {
        // Steering rule c: open a sub-turn for the queued interjection, fold its
        // output into this single completion.
        noteReply(conv, { text });
        const sub = await openSubTurn(text);
        if (sub) { all += text + "\n\n"; current = sub; continue; }
      }
      if (outcome.kind === "done" && !backstopUsed && !conv.officeNative && turnHitCallCutoff(current.toolCallsCompleted)) {
        backstopUsed = true;
        noteReply(conv, { text });
        const sub = await openSubTurn(text, capContinuationMessage(current.toolCallsCompleted));
        if (sub) {
          reasoning.add(`[m365-proxy] M365 stopped tool calls after ${current.toolCallsCompleted} in one turn; continuing in a fresh turn.`);
          all += text ? text + "\n\n" : "";
          current = sub;
          continue;
        }
      }
      noteReply(conv, { text });
      endNativeTurn(conv);
      // No text, no tool call, nothing held: an empty upstream reply → 502.
      if (outcome.kind === "done" && all === "" && text === "") {
        const { status, error } = emptyTurnError(current);
        return jsonResponse(status, { error });
      }
      const suffix = outcome.kind === "cancel" ? `\n\n(${outcome.reason})` : outcome.kind === "error" ? `\n\n(${outcome.message})` : "";
      return jsonResponse(200, {
        ...base,
        choices: [{ index: 0, message: { role: "assistant", content: all + text + suffix, ...reasoningField }, finish_reason: "stop" }],
      });
    }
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
