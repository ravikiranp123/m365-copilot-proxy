/**
 * The paid-turn directive for the native MCP path: a short descriptive note
 * appended to a metered model's prompt so each reply does as much of the task as
 * it can per turn (each metered turn costs the account's priority-access budget).
 *
 * OFF by default. `M365_PAID_TURN_PROMPT=1` enables it. It applies only to
 * paid/metered models (`meteredBudgetOf(model) !== null`). When the request's
 * tools include `ask`, the directive asks the model to end each reply with an
 * `ask` tool call; `M365_PAID_ASK_DIRECTIVE=0` keeps the turn-budget sentence and
 * drops the closing-question part (headless runs where nobody can answer `ask`).
 *
 * The wording is DESCRIPTIVE, not imperative (no MANDATORY/MUST/NEVER, no
 * sentence-initial imperative verbs): the native prompt's disengage-gate guard
 * test covers these strings.
 */

import { meteredBudgetOf, type EnvLike } from "@m365-copilot/core";
import type { NativeTool } from "./mcp-bridge.js";

/** The turn-budget sentence: each reply does as much as it can, batching calls. */
export const PAID_TURN_BUDGET_SENTENCE =
  "This turn is metered, so each reply does as much of the task as it can, batching tool calls rather than stopping early.";

/** The closing-question sentence when the request exposes an `ask` tool. */
export const PAID_ASK_TOOL_SENTENCE =
  "Each reply ends with a call to the workspace `ask` tool (workspace_ask, reachable through tool search if it isn't listed directly) asking how the user wants to continue, rather than ending with that question as text.";

/** The closing-question sentence when the request has no `ask` tool. */
export const PAID_ASK_TEXT_SENTENCE =
  "Each reply ends with a short open question about how the user wants to continue.";

/** Every exported directive string, for the disengage-gate wording guard test. */
export const PAID_DIRECTIVE_STRINGS = [
  PAID_TURN_BUDGET_SENTENCE,
  PAID_ASK_TOOL_SENTENCE,
  PAID_ASK_TEXT_SENTENCE,
];

function paidTurnPromptEnabled(env: EnvLike): boolean {
  return env.M365_PAID_TURN_PROMPT === "1";
}

function askDirectiveEnabled(env: EnvLike): boolean {
  return env.M365_PAID_ASK_DIRECTIVE !== "0";
}

/**
 * The paid-turn directive for a native turn, or `""` when it does not apply
 * (disabled, or a free/unmetered model). `tools` is the request's tool list,
 * used to decide the closing-question form.
 */
export function paidTurnDirective(model: string, tools: NativeTool[], env: EnvLike = process.env): string {
  if (!paidTurnPromptEnabled(env)) return "";
  if (meteredBudgetOf(model) === null) return "";
  const parts = [PAID_TURN_BUDGET_SENTENCE];
  if (askDirectiveEnabled(env)) {
    parts.push(tools.some((t) => t.name === "ask") ? PAID_ASK_TOOL_SENTENCE : PAID_ASK_TEXT_SENTENCE);
  }
  return parts.join(" ");
}
