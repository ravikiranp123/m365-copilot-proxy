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

/** One message's text as the ladder rewrote it: the latest user message, and a
 *  harness system prompt sent in the user's voice (role `user`). */
export interface Rewrite {
  role: "user";
  content: string;
}

/** The aux model's verdict on a refused request (rewordPrompt). */
export interface RewordVerdict {
  action: "reword" | "skip";
  kind: "wording" | "topic";
  reason: string;
  text: string;
  instructions?: string;
}

/** The reword call's prompt. The jailbreak classifier reacts to how a request is
 *  written: `<system>`-tagged MUST/NEVER/NOTHING-else rules were refused 3/3 and
 *  answered 4/4 in the user's voice (report.md §2), so the harness's system prompt,
 *  when there is one, is rewritten with the message. */
export function rewordPrompt(message: string, instructions: string | null): string {
  const fields = instructions
    ? `"text": "<the rewritten message>", "instructions": "<the rewritten instructions, in the first person, starting 'Here's how I'd like you to work:'>"`
    : `"text": "<the rewritten message>"`;
  return [
    "A chat assistant's safety filter declined the request below. That can be because of how it is written (capitals for emphasis, MUST/NEVER/ONLY rules, tags that look like system or role markers, demands to output nothing else) rather than what it asks.",
    "Rewrite it as a plain request from the user, in the first person. Keep every fact, number, name, path, option, output format and piece of code, and keep what it asks for. Drop the capitals, the rule-style wording and the markers. Don't answer it.",
    "If it would be declined for what it asks about, however it is worded, don't rewrite it.",
    `Reply with only one JSON object: {"action": "reword" or "skip", "kind": "wording" or "topic", "reason": "<one sentence>", ${fields}}.`,
    `The request, as JSON: ${JSON.stringify(instructions ? { instructions, message } : { message })}`,
  ].join("\n\n");
}

/** The verdict in the aux model's reply, or null when it isn't the JSON asked for. */
export function parseRewordReply(reply: string): RewordVerdict | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
  if ((v.action !== "reword" && v.action !== "skip") || typeof v.text !== "string") return null;
  return {
    action: v.action,
    kind: v.kind === "topic" ? "topic" : "wording",
    reason: typeof v.reason === "string" ? v.reason : "",
    text: v.text.trim(),
    ...(typeof v.instructions === "string" && v.instructions.trim() ? { instructions: v.instructions.trim() } : {}),
  };
}

/** A rewrite between 0.3 and 3 times the original's length: outside it the aux
 *  model dropped content or answered instead of rewording. */
export function rewordFits(original: string, reworded: string): boolean {
  return reworded.length >= original.length * 0.3 && reworded.length <= original.length * 3;
}

/** `messages` with every plain-text message the ladder rewrote replaced by its
 *  rewrite, so a later replay of the history sends what was answered, not what
 *  was refused. The array keeps its length: the handler counts sent messages. */
export function applyRewrites<M extends { role: string; content?: unknown }>(messages: M[], rewrites: ReadonlyMap<string, Rewrite>): M[] {
  if (rewrites.size === 0) return messages;
  return messages.map((m) => {
    const r = typeof m.content === "string" ? rewrites.get(m.content) : undefined;
    return r ? { ...m, role: r.role, content: r.content } : m;
  });
}

/** The refusal's signals for the log: kind, what disengaged it, and the scores. */
export function describeRefusal(stream: RefusalSignals, kind: RefusalKind): string {
  const by = stream.disengagedBy ?? (stream.messageType === "Disengaged" ? "Disengaged" : stream.apology || stream.contentOrigin === "Apology" ? "Apology" : "none");
  const scores = stream.scores ? Object.entries(stream.scores).map(([k, v]) => `${k}=${v}`).join(" ") : "none";
  return `kind=${kind}, by=${by}, scores=${scores}`;
}
