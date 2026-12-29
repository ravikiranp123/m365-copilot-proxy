/**
 * The prompt text for the native MCP path. The tools reach the model through
 * Microsoft's own discovery (`server/discover` → `tools/list`), so the prompt
 * carries no fenced tool contract — it renders the conversation as today and
 * adds one soft sentence:
 *
 *   - turn 0: a descriptive sentence naming this request's tools as
 *     `workspace_<name>`, placed after the last system message, and again
 *     right before the latest user message when the turn carries earlier
 *     history (a fresh M365 thread re-sent the conversation after a restart,
 *     model switch or compaction), where the first copy sits far above it;
 *   - turn 0 of a thread that replays earlier history (fresh reason
 *     `history-without-pool` or `resolve-miss`), with
 *     `M365_NATIVE_REPLAY_DISCOVERY=1`: a second sentence after the first, in
 *     both places, saying the workspace tools load through tool search first
 *     (replay-shape matrix: first-call loading 1/6 → 6/6);
 *   - turn ≥1, for a model whose continuation hint is on: one sentence saying
 *     the conversation's tools can be called again directly, with no re-discovery.
 *
 * The sentences stay soft: no upper-case words, none of the imperatives that
 * raise the disengage score (`eeef2d3`). A guard test covers the exported
 * strings.
 */

import {
  currentFramingVariant,
  defaultFramingForModel,
  envFlag,
  optionalEnvFlag,
  formatMessages,
  nativeSettings,
  type Message,
  type NativeTransport,
} from "@m365-copilot/core";
import type { NativeTool } from "./mcp-bridge.js";

/** Turn-0 sentence; `{tools}` is replaced with the `workspace_<name>` list.
 *  Descriptive, not imperative: it states what is available and what a call
 *  returns, so it reads as context rather than an instruction (the disengage
 *  gate scores sentence-initial imperatives). */
export const NATIVE_MCP_FIRST_TURN_TEMPLATE =
  "The tools for this request are available as {tools}, and a call returns the tool's real result.";

/** Turn-0 sentence on an Office app's agent (native-mcp.ts, officeNative); `{tools}` is
 *  replaced with the tool names. The agent has a workspace of its own, where it looks for
 *  a task's files unless told where they are. Descriptive (disengage guard). */
export const OFFICE_NATIVE_FIRST_TURN_TEMPLATE =
  "The files and commands of this task are on the user's machine, which the tools {tools} reach; the agent's own workspace doesn't have them, and a call returns the tool's real result.";

/** Put before the harness's system prompt, which an Office app's agent gets after the conversation. */
export const OFFICE_NATIVE_INSTRUCTIONS_LEAD = "The coding harness's own instructions, for context:";

/** Turn-≥1 continuation sentence for a model whose hint is on. */
export const NATIVE_MCP_CONTINUATION_SENTENCE =
  "The tools from earlier in this conversation stay available directly as workspace tools, with no need to list them again.";

/** The priming turn's whole message (native-mcp.ts, nativePrimeApplies): a
 *  tool-free opener so the real request runs as the thread's second turn.
 *  Descriptive and soft (disengage guard). */
export const NATIVE_MCP_PRIME_MESSAGE =
  "This message opens the conversation, and the request itself follows in the next message. A one-word reply, ready, is all this one needs.";

/** The marker on both sides of a rollover (M365_NATIVE_HANDOVER_NOTE): in the
 *  prompt's note, in the held call's placeholder, and on the real result that
 *  opens the next turn. */
export const NATIVE_HANDOVER_MARKER = "[turn-handover]";

/** The note telling the model when the proxy hands a long run of tool calls to
 *  a fresh turn, for this model and transport (`{n}` = the call limit). Soft
 *  and descriptive (disengage guard). Under test. */
export const NATIVE_MCP_HANDOVER_NOTE_TEMPLATE =
  `On this connection a long run of tool calls continues across turns: after {n} tool calls in one turn, the conversation moves to a fresh turn. This handover is planned and expected. It is not an error, the tools are not lost or switched off, and the same tools are available again in the next turn, so a long task keeps going there instead of being given up, cut short, or reported as blocked, and there is no need to search for the tools again. The {n}th call's result in the old turn reads ${NATIVE_HANDOVER_MARKER} instead of its output, and the next turn opens with that same call's real output, marked ${NATIVE_HANDOVER_MARKER}. The call ran exactly once and succeeded or failed as that output says; the earlier calls' results stand as they were, so the work carries on from the next step without checking or redoing earlier calls.`;

/** The held call's result in the old turn at a handover (note on). */
export const NATIVE_HANDOVER_PLACEHOLDER =
  `${NATIVE_HANDOVER_MARKER} This call ran, and its output arrives at the start of the next turn, where the same tools are available again. The handover is planned, not a failure, and the task carries on in that turn.`;

/** Put before the real result that opens the turn after a handover (note on). */
export const NATIVE_HANDOVER_RESULT_PREFIX =
  `${NATIVE_HANDOVER_MARKER} This is the output of the call that was running at the handover; it ran once. The tools are available again in this turn, and the task carries on from here.`;

/** The handover note for a turn whose rollover comes after `n` calls, or null
 *  when the note is off or the turn never rolls over. On per model
 *  (`handoverNote`, default true); M365_NATIVE_HANDOVER_NOTE=0/1 overrides
 *  every model. With the note, Sonnet 5.5 on Chathub never read the handover
 *  call as failed (0 of 7 rollovers, n=2), against 1 of 6 without (Dec 25). */
export function nativeHandoverNote(n: number, model: string, transport: NativeTransport, env: Record<string, string | undefined> = process.env): string | null {
  if (n <= 0) return null;
  const on = optionalEnvFlag("M365_NATIVE_HANDOVER_NOTE", env) ?? nativeSettings(model, transport).handoverNote;
  return on ? NATIVE_MCP_HANDOVER_NOTE_TEMPLATE.replaceAll("{n}", String(n)) : null;
}

/** Turn-0 sentence appended on a thread that replays earlier history, where the
 *  model otherwise calls a workspace tool before M365 has loaded it. Descriptive,
 *  appended to the first-turn sentence rather than replacing it. */
export const NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE =
  "In a new thread these workspace tools load through tool search (api_tool_search_tools), so a tool search comes before the first workspace call.";

/** Every exported prompt string, for the disengage-gate guard test. */
export const NATIVE_MCP_PROMPT_STRINGS = [
  OFFICE_NATIVE_FIRST_TURN_TEMPLATE,
  OFFICE_NATIVE_INSTRUCTIONS_LEAD,
  NATIVE_MCP_FIRST_TURN_TEMPLATE,
  NATIVE_MCP_CONTINUATION_SENTENCE,
  NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE,
  NATIVE_MCP_PRIME_MESSAGE,
  NATIVE_MCP_HANDOVER_NOTE_TEMPLATE,
  NATIVE_HANDOVER_PLACEHOLDER,
  NATIVE_HANDOVER_RESULT_PREFIX,
];

/** Whether turn 0 gets the replay discovery sentence: the flag is on, the turn
 *  opens the M365 conversation, and the conversation replays earlier history. */
export function replayDiscoveryApplies(
  isFirstTurn: boolean,
  freshReason: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const replays = freshReason === "history-without-pool" || freshReason === "resolve-miss";
  return isFirstTurn && replays && envFlag("M365_NATIVE_REPLAY_DISCOVERY", false, env);
}

/** The agent's plugin namespace, which M365 puts before each tool name. It is
 *  `workspace` in the harness packages; M365_NATIVE_TOOL_NAMESPACE matches an
 *  agent published under another one. */
export function nativeToolNamespace(env: Record<string, string | undefined> = process.env): string {
  return env.M365_NATIVE_TOOL_NAMESPACE?.trim() || "workspace";
}

/** The `<namespace>_<name>` identifier for each tool, as the model sees it. */
export function nativeMcpToolNames(tools: NativeTool[]): string[] {
  const ns = nativeToolNamespace();
  return tools.map((t) => `${ns}_${t.name}`);
}

function firstTurnSentence(tools: NativeTool[]): string {
  return NATIVE_MCP_FIRST_TURN_TEMPLATE.replace("{tools}", nativeMcpToolNames(tools).join(", "));
}

/** Render a native-MCP turn's prompt: the conversation plus the soft sentence. */
export function formatNativeMcpPrompt(
  messages: Message[],
  tools: NativeTool[],
  isFirstTurn: boolean,
  model: string,
  transport: NativeTransport,
  /** Send the continuation sentence whatever the model's setting: a turn the
   *  proxy opened itself (rollover) must not leave the model to rediscover tools. */
  alwaysHint = false,
  /** Turn 0 of a replayed thread: append the replay discovery sentence. */
  replayDiscovery = false,
  /** Where a tool result looks up the call that produced it (name and
   *  arguments); defaults to `messages`. A rollover replays results whose
   *  calls are in the client's request, not in the messages sent. */
  history: Message[] = messages,
  /** This turn's rollover point (tool calls), for the handover note; 0 = none. */
  rolloverAt = 0,
  /** An Office app's agent, which lists the tools to the model itself: the first turn says where
   *  the task's files are (OFFICE_NATIVE_FIRST_TURN_TEMPLATE), and nothing else is added. */
  office = false,
): string {
  // Native formatting sends no fenced tool contract (the tools reach the model
  // through M365's own discovery), so the only thing the framing variant changes
  // here is the transcript style: the tags wrapping the harness system prompt
  // (transcriptStyleForVariant). With M365_NATIVE_MODEL_FRAMING off we keep the
  // historical `<system>` wrapper byte-for-byte: formatMessages gets no variant
  // and falls back to baseline, i.e. SYSTEM_STYLE. With it on we follow the
  // emulated path's resolution: the model's default framing
  // (defaultFramingForModel), still overridable by M365_FRAMING_VARIANT /
  // M365_FRAMING_FILE through currentFramingVariant. So claude-auto, claude-opus*,
  // claude-sonnet* and gpt-6*-sol get their <harness_system_prompt> (or
  // user-voice) wrapper instead of `<system>`, which Sonnet reads as a forged
  // system prompt and which raises the disengage score (AGENTS.md framing
  // bullets). A relay/relay_batch default contributes only its system-prompt
  // wrapping here (USER_VOICE_STYLE): the relay tool instructions live in
  // formatToolDefinitions, which the native path never reaches (no tools passed).
  const framing = envFlag("M365_NATIVE_MODEL_FRAMING", false)
    ? currentFramingVariant(defaultFramingForModel(model))
    : undefined;
  if (office) {
    // Excel's agent took a turn that opened with the harness's system prompt for an
    // instruction to work in its own workspace, and called none of the client's tools
    // (5 prompt shapes of 5, Dec 29); with the request first and that prompt after it,
    // it called them (2 of 2). So the conversation goes first, the instructions last.
    const system = messages.filter((m) => m.role === "system");
    const rest = messages.filter((m) => m.role !== "system");
    const parts = [formatMessages(rest, undefined, "none", undefined, framing, history)];
    if (isFirstTurn) parts.push(OFFICE_NATIVE_FIRST_TURN_TEMPLATE.replace("{tools}", tools.map((t) => t.name).join(", ")));
    if (system.length) parts.push(`${OFFICE_NATIVE_INSTRUCTIONS_LEAD}\n${system.map((m) => (typeof m.content === "string" ? m.content : formatMessages([m], undefined, "none"))).join("\n\n")}`);
    return parts.join("\n\n");
  }
  const base = isFirstTurn
    ? replayDiscovery
      ? `${firstTurnSentence(tools)} ${NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE}`
      : firstTurnSentence(tools)
    : alwaysHint
      ? NATIVE_MCP_CONTINUATION_SENTENCE
      : nativeSettings(model, transport).continuationHint
        ? NATIVE_MCP_CONTINUATION_SENTENCE
        : null;
  const handover = nativeHandoverNote(rolloverAt, model, transport);
  const sentence = base && handover ? `${base} ${handover}` : base ?? handover;

  if (!sentence) return formatMessages(messages, undefined, "none", undefined, framing);

  let lastSystem = -1;
  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "system") lastSystem = i;
    if (messages[i].role === "user") lastUser = i;
  }
  // Turn 0 of a thread that carries earlier history: the sentence after the
  // system prompt can sit hundreds of kB above the request, so it goes right
  // before the latest user message too.
  const repeatAt = isFirstTurn && lastUser > lastSystem && messages.slice(lastSystem + 1, lastUser).some((m) => m.role === "assistant")
    ? lastUser
    : -1;

  const parts: string[] = [];
  const render = (from: number, to: number) => {
    if (to > from) parts.push(formatMessages(messages.slice(from, to), undefined, "none", undefined, framing, history));
  };
  if (lastSystem < 0) {
    parts.push(sentence);
  } else {
    parts.push(formatMessages(messages.slice(0, lastSystem + 1), undefined, "none", undefined, framing), sentence);
  }
  if (repeatAt < 0) {
    render(lastSystem + 1, messages.length);
  } else {
    render(lastSystem + 1, repeatAt);
    parts.push(sentence);
    render(repeatAt, messages.length);
  }
  return parts.join("\n\n");
}
