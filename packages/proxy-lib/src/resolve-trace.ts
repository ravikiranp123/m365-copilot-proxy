/**
 * Diagnostics for SessionPool.resolve and the native turn it leads to: why a
 * request got a fresh M365 conversation, and a short signature of the messages
 * around the point a continuation should line up, so a client that drops or
 * reorders history (a missing assistant reply) is visible in one log line.
 */

import { createHash } from "node:crypto";

/** The message fields the signature reads (a ParsedMessage subset). */
export interface TraceMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id?: string }[] | null;
  tool_call_id?: string;
}

/** A pooled conversation as resolve sees it. */
export interface PooledConversation {
  cid: string;
  activeRequests: number;
  sentMessageCount: number;
  lastReply: string | null;
  /** tailSignature of the request that last ran on it. */
  sentTail?: string;
}

/** Why resolve opened a fresh conversation. */
export type FreshReason =
  /** Nothing pooled under the fingerprint, and the request carries no earlier reply. */
  | "first-message"
  /** Nothing pooled, but the request carries earlier replies: a proxy restart, an
   *  evicted conversation, or another process served the earlier turns. */
  | "history-without-pool"
  /** Pooled conversations exist and none of them continues into this request. */
  | "resolve-miss";

/** Why one pooled conversation was passed over. */
export type RejectReason =
  | "busy"
  /** The request has no more messages than the conversation already sent. */
  | "not-longer"
  /** Several conversations share the fingerprint and this one's last reply is not
   *  at the request's continuation point. */
  | "reply-mismatch";

/** `<role initial>:<6 hex>` for one message. */
export function messageSignature(m: TraceMessage): string {
  const payload = JSON.stringify([m.content ?? null, (m.tool_calls ?? []).map((c) => c.id ?? null), m.tool_call_id ?? null]);
  return `${m.role[0] ?? "?"}:${createHash("sha256").update(payload).digest("hex").slice(0, 6)}`;
}

/** The signatures of the last `n` messages, oldest first. */
export function tailSignature(messages: TraceMessage[], n = 3): string {
  return messages.slice(-n).map(messageSignature).join(" ");
}

/** The roles of `messages` as initials (`suatu…`). */
export function roleSequence(messages: TraceMessage[]): string {
  return messages.map((m) => m.role[0] ?? "?").join("");
}

/** Why `conv` was not taken as this request's conversation (resolve's own test). */
export function rejectReason(conv: PooledConversation, messageCount: number): RejectReason {
  if (conv.activeRequests > 0) return "busy";
  if (messageCount <= conv.sentMessageCount) return "not-longer";
  return "reply-mismatch";
}

/** Classify a fresh conversation from the pooled ones it could have continued. */
export function freshReason(messages: TraceMessage[], pooled: PooledConversation[]): FreshReason {
  if (pooled.length > 0) return "resolve-miss";
  return messages.some((m) => m.role === "assistant") ? "history-without-pool" : "first-message";
}

/**
 * One line per passed-over conversation: why, and the stored conversation's tail
 * next to the request's messages at the point where it should continue. When the
 * request's slice ending at `sentMessageCount` doesn't carry the stored tail, the
 * client changed history the proxy had already sent.
 */
export function describeRejection(
  conv: PooledConversation,
  messages: TraceMessage[],
  echoedKey: string | null,
): string {
  const reason = rejectReason(conv, messages.length);
  const atSent = tailSignature(messages.slice(0, conv.sentMessageCount));
  const historyMatches = conv.sentTail === undefined ? "unknown" : conv.sentTail === atSent ? "same" : "changed";
  const reply = conv.lastReply === null ? "none-recorded" : echoedKey === conv.lastReply ? "match" : "mismatch";
  return [
    `rejected cid=${conv.cid} reason=${reason}`,
    `activeRequests=${conv.activeRequests} sentMessageCount=${conv.sentMessageCount} requestMessages=${messages.length}`,
    `lastReply=${reply} sentHistory=${historyMatches}`,
    `storedTail=[${conv.sentTail ?? ""}] requestTailAtSent=[${atSent}] requestTail=[${tailSignature(messages)}]`,
    `requestRolesTail=${roleSequence(messages.slice(-12))}`,
  ].join(" ");
}

/** What the native per-turn summary concludes about the turn's tools. */
export type NativeToolOutcome =
  | "no-tool-activity"
  | "tools-used"
  /** M365 recorded tool invocations, yet no tools/call reached /mcp. */
  | "calls-never-reached-mcp"
  /** The reply carries M365's own text for a tool it could not run. */
  | "tools-missing-reply";

const MISSING_TOOL_TEXT = /NO CONTENT AVAILABLE|Loaded tools are|Could not find tool/i;

/** Classify a finished native turn from its /mcp traffic, M365's tool frames and its text. */
export function nativeToolOutcome(t: { calls: number; frames: number; text: string }): NativeToolOutcome {
  if (MISSING_TOOL_TEXT.test(t.text)) return "tools-missing-reply";
  if (t.frames > t.calls) return "calls-never-reached-mcp";
  return t.calls > 0 ? "tools-used" : "no-tool-activity";
}
