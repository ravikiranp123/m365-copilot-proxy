/**
 * The prompt text for the native MCP path. The tools reach the model through
 * Microsoft's own discovery (`server/discover` → `tools/list`), so the prompt
 * carries no fenced tool contract — it renders the conversation as today and
 * adds one soft sentence:
 *
 *   - turn 0: a descriptive sentence naming this request's tools as
 *     `workspace_<name>`, placed after the last system message;
 *   - turn ≥1, for a model whose continuation hint is on: one sentence saying
 *     the conversation's tools can be called again directly, with no re-discovery.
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

/** Turn-≥1 continuation sentence for a model whose hint is on. */
export const NATIVE_MCP_CONTINUATION_SENTENCE =
  "The tools from earlier in this conversation stay available directly as workspace tools, with no need to list them again.";

/** Every exported prompt string, for the disengage-gate guard test. */
export const NATIVE_MCP_PROMPT_STRINGS = [NATIVE_MCP_FIRST_TURN_TEMPLATE, NATIVE_MCP_CONTINUATION_SENTENCE];

/** The `workspace_<name>` identifier for each tool, as the model sees it. */
export function nativeMcpToolNames(tools: NativeTool[]): string[] {
  return tools.map((t) => `workspace_${t.name}`);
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
): string {
  const sentence = isFirstTurn
    ? firstTurnSentence(tools)
    : nativeSettings(model, transport).continuationHint
      ? NATIVE_MCP_CONTINUATION_SENTENCE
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
