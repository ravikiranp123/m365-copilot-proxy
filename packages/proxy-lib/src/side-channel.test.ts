import { describe, expect, it } from "vitest";
import { isSideChannelRequest } from "./side-channel.js";
import type { Message } from "@m365-copilot/core";

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });

// The real marker omp's cache-warm turn carries (switchover gate capture).
const CACHE_WARM = `<system-reminder>
Ephemeral side-channel turn; reuses current conversation context.
Tool catalog attached only to keep prompt cache warm; tools NOT available this turn.
Do NOT emit tool calls; reply plain text only. Tool calls discarded without execution.
</system-reminder>`;
const PREDICTION = `<composer-prediction>
Predict the user's next message in this conversation. Reply with that message only.
</composer-prediction>`;

describe("isSideChannelRequest", () => {
  it("detects a cache-warm turn by its trailing ephemeral marker", () => {
    expect(isSideChannelRequest([user("run the tools"), assistant("ok"), user(CACHE_WARM)])).toBe(true);
  });

  it("detects a composer-prediction turn", () => {
    expect(isSideChannelRequest([user("run the tools"), assistant("ok"), user(PREDICTION)])).toBe(true);
  });

  it("detects a combined cache-warm + prediction turn (two trailing user messages)", () => {
    expect(isSideChannelRequest([user("run the tools"), assistant("ok"), user(CACHE_WARM), user(PREDICTION)])).toBe(true);
  });

  it("is false for an ordinary turn", () => {
    expect(isSideChannelRequest([user("read probe.txt"), assistant("done"), user("now count its lines")])).toBe(false);
  });

  it("is false when the marker is only in earlier history, not the trailing user run", () => {
    // A real turn quoting the marker earlier, then a genuine user message and a
    // tool result after it: the trailing run (after the last assistant) is the
    // genuine user turn, so it must not be treated as a side-channel.
    const msgs: Message[] = [
      user("run the tools"),
      user(CACHE_WARM), // quoted earlier
      assistant("ok"),
      user("read probe.txt for real"),
    ];
    expect(isSideChannelRequest(msgs)).toBe(false);
  });

  it("is false for an empty message list", () => {
    expect(isSideChannelRequest([])).toBe(false);
  });
});
