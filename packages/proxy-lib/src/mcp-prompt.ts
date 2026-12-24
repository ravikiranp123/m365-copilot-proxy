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
 *   - turn ≥1, for a model whose continuation hint is on: one sentence saying
 *     the conversation's tools can be called again directly, with no re-discovery.
 *
 * The sentences stay soft: no upper-case words, none of the imperatives that
 * raise the disengage score (`eeef2d3`). A guard test covers the exported
 * strings.
 */

import { formatMessages, nativeSettings, type Message, type NativeTransport } from "@m365-copilot/core";
import type { NativeTool } from "./mcp-bridge.js";

/** Turn-0 sentence, sent on every fresh upstream conversation (first message,
 *  restart, resolve miss); `{tools}` is replaced with the `workspace_<name>` list.
 *  M365 loads the MCP tools only after its own discovery step, so a direct call
 *  before it finds no tool and M365 answers "NO CONTENT AVAILABLE" itself; the
 *  sentence puts discovery first. Soft, not imperative: the disengage gate scores
 *  sentence-initial imperatives and words such as "must". */
export const NATIVE_MCP_FIRST_TURN_TEMPLATE =
  "In a new conversation these tools load through tool discovery (api_tool_search_tools), so the first step is a tool discovery call before any other tool call; after it, the tools it lists are available as {tools}, and a call returns the tool's real result.";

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
  /** Send the continuation sentence whatever the model's setting: a turn the
   *  proxy opened itself (rollover) must not leave the model to rediscover tools. */
  alwaysHint = false,
): string {
  const sentence = isFirstTurn
    ? firstTurnSentence(tools)
    : alwaysHint || nativeSettings(model, transport).continuationHint
      ? NATIVE_MCP_CONTINUATION_SENTENCE
      : null;

  if (!sentence) return formatMessages(messages, undefined, "none");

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
    if (to > from) parts.push(formatMessages(messages.slice(from, to), undefined, "none", undefined, undefined, messages));
  };
  if (lastSystem < 0) {
    parts.push(sentence);
  } else {
    parts.push(formatMessages(messages.slice(0, lastSystem + 1), undefined, "none"), sentence);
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
