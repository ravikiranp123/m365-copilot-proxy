// What refused a turn, read from the turn's own wire signals (docs/hypotheses.md §81).
//
// The canned text is the same for every kind ("Sorry, it looks like I can't chat
// about this…"), so the text never decides; the messages around it do:
// - `m365`: M365's jailbreak classifier. A `messageType: "Disengaged"` message
//   (`JailBreakClassifier` on StreamHub, "> Conversation disengaged" on Chathub).
//   It reacts to how the prompt is written, so a fresh thread, user-voice framing
//   or a reworded prompt can get an answer.
// - `model`: the model's own content filter. The turn's scores carry
//   `content_filter: 1` and no Disengaged message. It reacts to the topic: the six
//   GPQA Biology prompts claude-auto refused were refused 22 of 22 times, however
//   they were worded, so nothing is retried.
// - `unknown`: an `Apology` with neither signal. Treated like `m365`.

import type { CopilotStream } from "@m365-copilot/core";

export type RefusalKind = "m365" | "model" | "unknown";

type RefusalSignals = Pick<CopilotStream, "messageType" | "disengagedBy" | "apology" | "contentOrigin" | "scores" | "hasContent">;

/** Who refused the turn, or null when nothing did. A `Disengaged` message wins
 *  over `content_filter` (a turn with both hasn't been seen). `content_filter`
 *  counts only on a turn that reads as a refusal (an `Apology`, or no text), so
 *  a score on an answered turn can't throw the answer away. */
export function refusalKind(stream: RefusalSignals): RefusalKind | null {
  if (stream.disengagedBy || stream.messageType === "Disengaged") return "m365";
  const apology = !!stream.apology || stream.contentOrigin === "Apology";
  if ((stream.scores?.content_filter ?? 0) >= 1 && (apology || !stream.hasContent)) return "model";
  return apology ? "unknown" : null;
}

/** The refusal's signals for the log: kind, what disengaged it, and the scores. */
export function describeRefusal(stream: RefusalSignals, kind: RefusalKind): string {
  const by = stream.disengagedBy ?? (stream.messageType === "Disengaged" ? "Disengaged" : stream.apology || stream.contentOrigin === "Apology" ? "Apology" : "none");
  const scores = stream.scores ? Object.entries(stream.scores).map(([k, v]) => `${k}=${v}`).join(" ") : "none";
  return `kind=${kind}, by=${by}, scores=${scores}`;
}
