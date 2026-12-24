/**
 * The bridge between Microsoft's MCP callback endpoint and the OpenAI client's
 * tool loop, keyed by upstream conversation id (cid).
 *
 * When Microsoft's orchestrator posts `tools/call` to `/mcp`, the MCP handler
 * `parkCall`s it here: the returned promise is the tool result, and the call is
 * surfaced as an event the proxy's streaming handler reads (`awaitNextEvent`) so
 * it can emit an OpenAI `tool_calls` chunk. The client answers with a `role: tool`
 * message, and the handler `resolveToolResult`s it, completing the parked call —
 * all without opening a second M365 turn.
 *
 * Deliberately small: none of integration's owner cache, discovery fan-out,
 * catalog prep, allowlist reinjection, cache-TTL or framing switches.
 */

import { parseEnvFlag, warnOnStderr, type EnvLike } from "@m365-copilot/core";
import type { ToolRoute } from "./tool-bindings.js";

/** A tool as the OpenAI client declared it, in MCP shape. */
export interface NativeTool {
  name: string;
  description?: string;
  /** JSON Schema for the tool's arguments, as the client sent it. */
  inputSchema: Record<string, unknown>;
}

/** A tool call parked while the proxy asks the client to run it. */
export interface ParkedToolCall {
  callId: string;
  name: string;
  arguments: unknown;
}

/** The content the client returns for a tool call (an MCP content array). */
export type ToolResultContent = unknown;

/** What a parked call resolves to: the MCP `tools/call` result. */
export interface ToolCallResult {
  content: ToolResultContent;
  isError?: boolean;
}

/** An event the streaming handler consumes to drive the OpenAI tool loop. */
export type BridgeEvent =
  | { type: "call"; call: ParkedToolCall }
  | { type: "cancel"; reason: string };

const SIXTY_MIN_MS = 3_600_000;
const DEFAULT_TIMEOUT_MS = 10_800_000;

/**
 * The parked-call timeout: default 3 h. A value below 60 min is raised to it
 * with one warning (Microsoft's own call budget is long; a short proxy timeout
 * would fail real tool runs). An unreadable value falls back to the default.
 */
export function nativeMcpTimeoutMs(env: EnvLike = process.env, warn: (m: string) => void = warnOnStderr): number {
  const raw = env.M365_NATIVE_MCP_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  if (n < SIXTY_MIN_MS) {
    warn(`M365_NATIVE_MCP_TIMEOUT_MS=${raw} is below the 60 minute minimum; using 3600000`);
    return SIXTY_MIN_MS;
  }
  return n;
}

/** The SSE keepalive-comment interval (ms) for a parked `/mcp` tool call: default
 *  15 s, `0` disables it. A negative or unreadable value falls back to the
 *  default. Passed to the SDK's createMcpHandler as `keepAliveMs`. */
export function nativeMcpKeepaliveMs(env: EnvLike = process.env): number {
  const raw = env.M365_NATIVE_MCP_KEEPALIVE_MS?.trim();
  if (!raw) return 15_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 15_000;
}

/** Whether the read-only hint is on (ON by default; set M365_NATIVE_MCP_READONLY_HINT=0 to turn off). */
export function nativeMcpReadonlyHint(env: EnvLike = process.env): boolean {
  return parseEnvFlag(env.M365_NATIVE_MCP_READONLY_HINT) ?? true;
}

interface Pending {
  resolve: (r: ToolCallResult) => void;
  timer: NodeJS.Timeout;
}

interface CidState {
  tools: NativeTool[];
  /** The profile and tool profile the conversation was routed by, when profiles are on. */
  route?: ToolRoute;
  pending: Map<string, Pending>;
  events: BridgeEvent[];
  waiters: ((e: BridgeEvent) => void)[];
}

export interface McpToolBridgeOptions {
  /** Override the parked-call timeout; defaults to the env-derived value. */
  timeoutMs?: number;
}

/** `/mcp` traffic for one conversation since its current turn started. */
export interface McpTraffic {
  lists: number;
  calls: number;
}

export class McpToolBridge {
  private readonly cids = new Map<string, CidState>();
  /** Kept apart from `cids`: a tools/list can reach a cid the bridge has no
   *  catalog for, and that is exactly what the per-turn summary has to show. */
  private readonly traffic = new Map<string, McpTraffic>();
  private readonly timeoutMs: number;

  constructor(options: McpToolBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? nativeMcpTimeoutMs();
  }

  private state(cid: string): CidState {
    let s = this.cids.get(cid);
    if (!s) {
      s = { tools: [], pending: new Map(), events: [], waiters: [] };
      this.cids.set(cid, s);
    }
    return s;
  }

  /** Register (or replace) the tool catalog for a conversation, with the tool
   *  route its request was routed by (profiles on). */
  registerTools(cid: string, tools: NativeTool[], route?: ToolRoute): void {
    const s = this.state(cid);
    s.tools = tools;
    s.route = route;
  }

  /** The tool route of a conversation, so its `/mcp` traffic keeps its profile's binding. */
  routeFor(cid: string): ToolRoute | undefined {
    return this.cids.get(cid)?.route;
  }

  /** The conversation's catalog, or undefined when it has none registered. */
  toolsFor(cid: string): NativeTool[] | undefined {
    return this.cids.get(cid)?.tools;
  }

  hasConversation(cid: string): boolean {
    return this.cids.has(cid);
  }

  /** Count a tools/list or tools/call that reached the handler for `cid`. */
  noteTraffic(cid: string, kind: "list" | "call"): void {
    const t = this.traffic.get(cid) ?? { lists: 0, calls: 0 };
    if (kind === "list") t.lists++;
    else t.calls++;
    this.traffic.set(cid, t);
  }

  /** `/mcp` traffic for `cid` since its current turn started. */
  trafficFor(cid: string): McpTraffic {
    const t = this.traffic.get(cid);
    return t ? { ...t } : { lists: 0, calls: 0 };
  }

  /** Whether `callId` is a tool call parked (held) in any conversation right now. */
  isCallParked(callId: string): boolean {
    for (const s of this.cids.values()) if (s.pending.has(callId)) return true;
    return false;
  }

  /** Begin a turn: clear any pending calls and queued events from before it. */
  startTurn(cid: string): void {
    const s = this.state(cid);
    for (const [, p] of s.pending) {
      clearTimeout(p.timer);
      p.resolve(errorResult("the native MCP turn was restarted before this tool call finished"));
    }
    s.pending.clear();
    s.events.length = 0;
    s.waiters.length = 0;
    this.traffic.delete(cid);
  }

  /** Park a tool call; the promise resolves when the client returns its result. */
  parkCall(cid: string, call: ParkedToolCall): Promise<ToolCallResult> {
    const s = this.state(cid);
    const result = new Promise<ToolCallResult>((resolve) => {
      const timer = setTimeout(() => {
        s.pending.delete(call.callId);
        resolve(errorResult(`the tool call timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      // Node: don't keep the process alive for a parked call.
      timer.unref();
      s.pending.set(call.callId, { resolve, timer });
    });
    this.emit(s, { type: "call", call });
    return result;
  }

  /** Complete a parked call with the client's tool result. */
  resolveToolResult(cid: string, callId: string, content: ToolResultContent, isError = false): boolean {
    const s = this.cids.get(cid);
    const pending = s?.pending.get(callId);
    if (!s || !pending) return false;
    clearTimeout(pending.timer);
    s.pending.delete(callId);
    pending.resolve(isError ? { content, isError: true } : { content });
    return true;
  }

  /** Cancel the turn: reject every parked call and emit a cancel event. */
  cancelTurn(cid: string, reason: string): void {
    const s = this.cids.get(cid);
    if (!s) return;
    for (const [, p] of s.pending) {
      clearTimeout(p.timer);
      p.resolve(errorResult(reason));
    }
    s.pending.clear();
    this.emit(s, { type: "cancel", reason });
  }

  /** Drop a conversation's state when its turn is over with nothing parked, so
   *  the bridge doesn't retain a tool catalog and queue per dead cid. A call still
   *  parked (held turn) keeps the cid; forget is a no-op then. */
  forget(cid: string): void {
    const s = this.cids.get(cid);
    if (!s || s.pending.size > 0) return;
    this.cids.delete(cid);
    this.traffic.delete(cid);
  }

  /** The next event for a conversation; waits when none is queued. */
  awaitNextEvent(cid: string): Promise<BridgeEvent> {
    const s = this.state(cid);
    const queued = s.events.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<BridgeEvent>((resolve) => s.waiters.push(resolve));
  }

  private emit(s: CidState, event: BridgeEvent): void {
    const waiter = s.waiters.shift();
    if (waiter) waiter(event);
    else s.events.push(event);
  }
}

function errorResult(message: string): ToolCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
