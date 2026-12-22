/** How long an idle conversation stays in the pool, in hours
 *  (M365_CONVERSATION_TTL_HOURS). M365 keeps a conversation much longer: one
 *  idle for 21 h still recalled its earlier turns (docs/hypotheses.md §46 F126).
 *  An evicted conversation's next request replays the whole history into a
 *  fresh M365 conversation, and a long history can be too big for M365 to keep
 *  (F125). It was 30 minutes. The profile layer drops a conversation's pin
 *  after the same idle time. */
const DEFAULT_CONVERSATION_TTL_HOURS = 24;
export function conversationTtlMs(): number {
  const hours = Number(process.env.M365_CONVERSATION_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_CONVERSATION_TTL_HOURS) * 3_600_000;
}
