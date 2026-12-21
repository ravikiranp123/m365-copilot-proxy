/**
 * Detect omp's ephemeral side-channel requests, split out of handler.ts so the
 * fork keeps this heuristic in one small file.
 *
 * With its defaults, omp fires requests that reuse the live session (same
 * session-affinity header, the same opener and the same tool catalog) but are
 * NOT part of the real conversation history:
 *   - prompt-cache warming (`providers.cacheWarming`): a turn whose last user
 *     message is a `<system-reminder>` beginning "Ephemeral side-channel turn …
 *     Tool catalog attached only to keep prompt cache warm; tools NOT available
 *     this turn.";
 *   - composer predictions (`composer.predictions`): a `<composer-prediction>`
 *     user message asking the model to guess the user's next line.
 *
 * Because they carry the opener and tools, they share the main conversation's
 * fingerprint, and because they re-send the whole history plus an extra
 * ephemeral message they look like a continuation — so without this guard they
 * advance the pooled conversation's `sentMessageCount` (and, on the native
 * path, consume its held turn). The next REAL turn then carries fewer messages
 * than that inflated count, is no longer seen as a continuation, and opens a
 * fresh M365 conversation with no discovered tools ("NO CONTENT AVAILABLE").
 *
 * The handler keys a side-channel request into its own conversation family so it
 * never touches the main conversation's state; its own thread is throwaway.
 */

import { getMessageContent, type Message } from "@m365-copilot/core";

/** Stable substrings omp puts in a side-channel request's trailing user message. */
const SIDE_CHANNEL_MARKERS = [
  "Ephemeral side-channel turn", // providers.cacheWarming
  "<composer-prediction>", // composer.predictions
] as const;

/**
 * Whether this request is one of omp's ephemeral side-channel turns (a
 * cache-warm or a composer-prediction turn). Checks the trailing run of `user`
 * messages — where omp appends the ephemeral instruction — for a marker, so a
 * real turn that merely quotes the text earlier in its history is not matched.
 */
export function isSideChannelRequest(messages: Pick<Message, "role" | "content">[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") break; // past the trailing user run
    const text = getMessageContent(m as Message);
    if (SIDE_CHANNEL_MARKERS.some((marker) => text.includes(marker))) return true;
  }
  return false;
}
