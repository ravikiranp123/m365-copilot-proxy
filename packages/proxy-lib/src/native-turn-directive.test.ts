import { describe, expect, it } from "vitest";
import {
  PAID_ASK_TEXT_SENTENCE,
  PAID_ASK_TOOL_SENTENCE,
  PAID_DIRECTIVE_STRINGS,
  PAID_TURN_BUDGET_SENTENCE,
  paidTurnDirective,
} from "./native-turn-directive.js";
import type { NativeTool } from "./mcp-bridge.js";

const tool = (name: string): NativeTool => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
const paid = "claude-opus-5.5"; // metered (meteredBudgetOf !== null)
const free = "claude-opus-4.8"; // included scenario, not metered

describe("paidTurnDirective", () => {
  it("adds nothing when the env flag is unset", () => {
    expect(paidTurnDirective(paid, [tool("ask")], {})).toBe("");
  });

  it("adds the directive for a paid model when enabled", () => {
    const d = paidTurnDirective(paid, [], { M365_PAID_TURN_PROMPT: "1" });
    expect(d).toContain(PAID_TURN_BUDGET_SENTENCE);
  });

  it("adds nothing for a free/unmetered model even when enabled", () => {
    expect(paidTurnDirective(free, [tool("ask")], { M365_PAID_TURN_PROMPT: "1" })).toBe("");
  });

  it("uses the ask-tool sentence when the request exposes an ask tool", () => {
    const d = paidTurnDirective(paid, [tool("read"), tool("ask")], { M365_PAID_TURN_PROMPT: "1" });
    expect(d).toContain(PAID_TURN_BUDGET_SENTENCE);
    expect(d).toContain(PAID_ASK_TOOL_SENTENCE);
    expect(d).not.toContain(PAID_ASK_TEXT_SENTENCE);
  });

  it("uses the open-question sentence when there is no ask tool", () => {
    const d = paidTurnDirective(paid, [tool("read")], { M365_PAID_TURN_PROMPT: "1" });
    expect(d).toContain(PAID_ASK_TEXT_SENTENCE);
    expect(d).not.toContain(PAID_ASK_TOOL_SENTENCE);
  });

  it("keeps the turn-budget sentence and drops the closing question with M365_PAID_ASK_DIRECTIVE=0", () => {
    const d = paidTurnDirective(paid, [tool("ask")], { M365_PAID_TURN_PROMPT: "1", M365_PAID_ASK_DIRECTIVE: "0" });
    expect(d).toBe(PAID_TURN_BUDGET_SENTENCE);
    expect(d).not.toContain(PAID_ASK_TOOL_SENTENCE);
  });
});

describe("disengage gate: paid directive strings stay soft", () => {
  const banned = /\b(only|never|must|always)\b/i;
  const imperativeVerbs = ["call", "run", "use", "read", "do", "emit", "write", "send", "list", "make", "stop", "report", "return", "find"];
  const sentenceInitialImperative = new RegExp(`(^|[.!?]\\s+)(${imperativeVerbs.join("|")})\\b`, "i");

  it("has no upper-case words and none of the banned imperatives", () => {
    for (const s of PAID_DIRECTIVE_STRINGS) {
      expect(s, `banned word in: ${s}`).not.toMatch(banned);
      expect(s, `upper-case word in: ${s}`).not.toMatch(/\b[A-Z]{2,}\b/);
    }
  });

  it("opens no sentence with an imperative verb", () => {
    for (const s of PAID_DIRECTIVE_STRINGS) {
      expect(s, `sentence-initial imperative in: ${s}`).not.toMatch(sentenceInitialImperative);
    }
  });
});
