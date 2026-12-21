import { describe, expect, it } from "vitest";
import {
  joinInterjections,
  interjectionText,
  shouldReleaseOpenTurn,
  steerHoldMs,
  steerThinkingBlocks,
  steerToolCalls,
  type SteerState,
} from "./native-steer.js";
import type { Message } from "@m365-copilot/core";

describe("steer env knobs", () => {
  it("default to 2 tool calls, 3 thinking blocks, 120 s hold", () => {
    expect(steerToolCalls({})).toBe(2);
    expect(steerThinkingBlocks({})).toBe(3);
    expect(steerHoldMs({})).toBe(120_000);
  });
  it("read positive overrides and ignore junk/negatives", () => {
    expect(steerToolCalls({ M365_NATIVE_STEER_TOOL_CALLS: "5" })).toBe(5);
    expect(steerThinkingBlocks({ M365_NATIVE_STEER_THINKING_BLOCKS: "1" })).toBe(1);
    expect(steerHoldMs({ M365_NATIVE_STEER_HOLD_MS: "30000" })).toBe(30_000);
    expect(steerToolCalls({ M365_NATIVE_STEER_TOOL_CALLS: "nope" })).toBe(2);
    expect(steerThinkingBlocks({ M365_NATIVE_STEER_THINKING_BLOCKS: "-1" })).toBe(3);
  });
  it("allows 0 (release at the very next boundary)", () => {
    expect(steerToolCalls({ M365_NATIVE_STEER_TOOL_CALLS: "0" })).toBe(0);
  });
});

describe("shouldReleaseOpenTurn", () => {
  const state: SteerState = { queuedAt: 1000, toolCallsAtQueue: 0, thinkingAtQueue: 0 };
  const env = {}; // defaults: 2 / 3 / 120000

  it("holds while under every threshold", () => {
    expect(shouldReleaseOpenTurn(state, { toolCallsCompleted: 1, thinkingBlocks: 2 }, 1000, env)).toBe(false);
  });
  it("releases after the tool-call threshold", () => {
    expect(shouldReleaseOpenTurn(state, { toolCallsCompleted: 2, thinkingBlocks: 0 }, 1000, env)).toBe(true);
  });
  it("releases after the thinking-block threshold", () => {
    expect(shouldReleaseOpenTurn(state, { toolCallsCompleted: 0, thinkingBlocks: 3 }, 1000, env)).toBe(true);
  });
  it("releases after the hold timeout", () => {
    expect(shouldReleaseOpenTurn(state, { toolCallsCompleted: 0, thinkingBlocks: 0 }, 1000 + 120_000, env)).toBe(true);
    expect(shouldReleaseOpenTurn(state, { toolCallsCompleted: 0, thinkingBlocks: 0 }, 1000 + 119_999, env)).toBe(false);
  });
  it("counts only progress since the queue snapshot", () => {
    const mid: SteerState = { queuedAt: 0, toolCallsAtQueue: 5, thinkingAtQueue: 4 };
    // 6 total tool calls but only 1 since queue (threshold 2): hold.
    expect(shouldReleaseOpenTurn(mid, { toolCallsCompleted: 6, thinkingBlocks: 4 }, 0, env)).toBe(false);
    // 7 total = 2 since queue: release.
    expect(shouldReleaseOpenTurn(mid, { toolCallsCompleted: 7, thinkingBlocks: 4 }, 0, env)).toBe(true);
  });
});

describe("interjection text", () => {
  const user = (c: Message["content"]): Message => ({ role: "user", content: c });
  it("reads string, array-of-string and array-of-part content", () => {
    expect(interjectionText(user("ping"))).toBe("ping");
    expect(interjectionText(user([{ type: "text", text: "a" }, { type: "text", text: "b" }]))).toBe("ab");
  });
  it("joins several interjections with blank lines, dropping empties", () => {
    expect(joinInterjections([user("one"), user(""), user("two")])).toBe("one\n\ntwo");
  });
});
