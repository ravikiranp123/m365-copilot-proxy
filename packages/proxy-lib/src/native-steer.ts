/**
 * Queued-message steering for the native MCP path.
 *
 * While a `tools/call` is parked (the client is running the tool), a harness like
 * omp can queue an orchestration/interjection message. The next request then
 * carries that `user` message after (or instead of) the tool result. Sending it
 * as a bare turn makes M365 refuse it ("Disengaged by JailBreak Classifier"), so
 * the proxy HOLDS the interjection and delivers it only at a safe boundary,
 * never by killing the open turn mid-stream.
 *
 * Release rule — hold until ANY of:
 *   a) a couple of tool calls (default 2) have completed on the held turn since
 *      the interjection was queued (M365_NATIVE_STEER_TOOL_CALLS);
 *   b) a few thinking blocks (default 3 CoT segments) have completed since then
 *      (M365_NATIVE_STEER_THINKING_BLOCKS);
 *   c) the current M365 turn ends (handled at the pump's `done` boundary);
 *   d) a hold timeout (default 120 s, M365_NATIVE_STEER_HOLD_MS).
 *
 * a/b/d deliver the interjection folded into the next tool-result continuation;
 * c opens the next native turn with the interjection plus the finished answer as
 * context. A bare interjection is never sent as a turn of its own.
 */

import type { EnvLike } from "@m365-copilot/core";
import type { Message } from "@m365-copilot/core";

function intEnv(name: string, def: number, env: EnvLike): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
}

/** Tool-call completions to wait for before releasing (default 2). */
export function steerToolCalls(env: EnvLike = process.env): number {
  return intEnv("M365_NATIVE_STEER_TOOL_CALLS", 2, env);
}

/** Thinking (CoT) blocks to wait for before releasing (default 3). */
export function steerThinkingBlocks(env: EnvLike = process.env): number {
  return intEnv("M365_NATIVE_STEER_THINKING_BLOCKS", 3, env);
}

/** The maximum hold before releasing at the next boundary (default 120 s). */
export function steerHoldMs(env: EnvLike = process.env): number {
  return intEnv("M365_NATIVE_STEER_HOLD_MS", 120_000, env);
}

/** The grace window to wait for a resend after a client abort of a held turn,
 *  before cancelling the upstream turn (default 10 s). omp aborts the SSE then
 *  resends with the queued interjection; this keeps the parked call alive across
 *  that gap. `0` disables the deferral (cancel immediately, as before). */
export function steerResendGraceMs(env: EnvLike = process.env): number {
  return intEnv("M365_NATIVE_STEER_RESEND_GRACE_MS", 10_000, env);
}

/** The snapshot taken when an interjection is first queued on a held turn. */
export interface SteerState {
  /** Date.now() when the first interjection was queued. */
  queuedAt: number;
  /** The held turn's completed-tool-call count at queue time. */
  toolCallsAtQueue: number;
  /** The held turn's thinking-block count at queue time. */
  thinkingAtQueue: number;
}

/** The held turn's live counters the release rule reads. */
export interface SteerCounters {
  toolCallsCompleted: number;
  thinkingBlocks: number;
}

/**
 * Whether a queued interjection should be released now (the turn is still open,
 * rules a/b/d). Pure, so it is unit-tested. Rule c (turn end) is decided at the
 * pump's `done` boundary, not here.
 */
export function shouldReleaseOpenTurn(state: SteerState, counters: SteerCounters, now: number, env: EnvLike = process.env): boolean {
  const toolsSince = counters.toolCallsCompleted - state.toolCallsAtQueue;
  const thinkingSince = counters.thinkingBlocks - state.thinkingAtQueue;
  return (
    toolsSince >= steerToolCalls(env) ||
    thinkingSince >= steerThinkingBlocks(env) ||
    now - state.queuedAt >= steerHoldMs(env)
  );
}

/** The plain text of a steering message (what the model should read). */
export function interjectionText(message: Message): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p.text ?? "")).join("");
  return "";
}

/** The combined text of queued interjections, newest rules last, as one block. */
export function joinInterjections(messages: Message[]): string {
  return messages.map(interjectionText).filter(Boolean).join("\n\n");
}
