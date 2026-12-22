/**
 * The prompt text for the native MCP path. The tools reach the model through
 * Microsoft's own discovery (`server/discover` → `tools/list`), so the prompt
 * carries no fenced tool contract — it renders the conversation as today and
 * adds one soft sentence:
 *
 *   - turn 0: a descriptive sentence naming this request's tools as
 *     `workspace_<name>`, placed after the last system message;
 *   - turn ≥1, for a model whose continuation hint is on: the F71.25 direct-call
 *     text naming the tools, which says to call `workspace_<name>` directly when
 *     the tool-search/tool-call wrappers fail. On StreamHub continuation turns
 *     Microsoft answers the wrappers with no content; this exact text took Opus
 *     4.8 from 0/3 to 3/3 three-turn runs, and Opus 4.8/5.5 continuation turns
 *     with a parked call from 43%/40% to 94–98%/67–87% in the worker logs. A
 *     softer rewrite that named no tools and dropped the wrapper fallback got
 *     0 of 8 (docs/hypotheses-native.md, *Re-evaluation*).
 *
 * The sentences stay soft: no upper-case words, none of the imperatives that
 * raise the disengage score (`eeef2d3`). A guard test covers the exported
 * strings.
 */

import { formatMessages, nativeSettings, type Message, type NativeTransport } from "@m365-copilot/core";
import type { NativeTool } from "./mcp-bridge.js";

/** Turn-0 sentence; `{tools}` is replaced with the `workspace_<name>` list.
 *  Descriptive, not imperative: it states what is available and what a call
 *  returns, so it reads as context rather than an instruction (the disengage
 *  gate scores sentence-initial imperatives). */
export const NATIVE_MCP_FIRST_TURN_TEMPLATE =
  "The tools for this request are available as {tools}, and a call returns the tool's real result.";

/** Turn-≥1 text for a model whose hint is on; `{tools}` is replaced with the
 *  `workspace_<name>` list. The F71.25 wording, kept as tested. */
export const NATIVE_MCP_CONTINUATION_TEMPLATE =
  "You can call these tools directly by name in this conversation: {tools}, even if a tool is not in your visible function list. " +
  "If a tool-search or tool-call wrapper fails or reports that a tool is directly callable, call that tool directly by its exposed name instead of retrying the wrapper.";

/** Every exported prompt string, for the disengage-gate guard test. */
export const NATIVE_MCP_PROMPT_STRINGS = [NATIVE_MCP_FIRST_TURN_TEMPLATE, NATIVE_MCP_CONTINUATION_TEMPLATE];

/** The `workspace_<name>` identifier for each tool, as the model sees it. */
export function nativeMcpToolNames(tools: NativeTool[]): string[] {
  return tools.map((t) => `workspace_${t.name}`);
}

function withTools(template: string, tools: NativeTool[]): string {
  return template.replace("{tools}", nativeMcpToolNames(tools).join(", "));
}

/** Render a native-MCP turn's prompt: the conversation plus the soft sentence. */
export function formatNativeMcpPrompt(
  messages: Message[],
  tools: NativeTool[],
  isFirstTurn: boolean,
  model: string,
  transport: NativeTransport,
): string {
  const sentence = isFirstTurn
    ? withTools(NATIVE_MCP_FIRST_TURN_TEMPLATE, tools)
    : nativeSettings(model, transport).continuationHint
      ? withTools(NATIVE_MCP_CONTINUATION_TEMPLATE, tools)
      : null;

  if (!sentence) return formatMessages(messages, undefined, "none");

  let lastSystem = -1;
  for (let i = 0; i < messages.length; i++) if (messages[i].role === "system") lastSystem = i;

  if (lastSystem < 0) {
    return [sentence, formatMessages(messages, undefined, "none")].join("\n\n");
  }
  const head = messages.slice(0, lastSystem + 1);
  const tail = messages.slice(lastSystem + 1);
  const parts = [formatMessages(head, undefined, "none"), sentence];
  if (tail.length) parts.push(formatMessages(tail, undefined, "none", undefined, undefined, messages));
  return parts.join("\n\n");
}
