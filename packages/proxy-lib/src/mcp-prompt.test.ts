import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_MCP_CONTINUATION_SENTENCE,
  NATIVE_MCP_PROMPT_STRINGS,
  NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE,
  formatNativeMcpPrompt,
  nativeMcpToolNames,
  replayDiscoveryApplies,
} from "./mcp-prompt.js";
import type { NativeTool } from "./mcp-bridge.js";
import type { Message } from "@m365-copilot/core";

const tool = (name: string): NativeTool => ({ name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } });
const tools = [tool("read"), tool("bash")];
const sys = (text: string): Message => ({ role: "system", content: text });
const user = (text: string): Message => ({ role: "user", content: text });

describe("nativeMcpToolNames", () => {
  it("prefixes each tool with workspace_", () => {
    expect(nativeMcpToolNames(tools)).toEqual(["workspace_read", "workspace_bash"]);
  });
});

describe("formatNativeMcpPrompt turn 0", () => {
  it("places one descriptive sentence listing the workspace tools after the last system message", () => {
    const out = formatNativeMcpPrompt([sys("you are helpful"), user("read the file")], tools, true, "claude-opus-4.8", "streamhub");
    expect(out).toContain("workspace_read");
    expect(out).toContain("workspace_bash");
    // The sentence sits after the system block and before the user turn.
    const sysIdx = out.indexOf("</system>");
    const sentenceIdx = out.indexOf("workspace_read");
    const userIdx = out.indexOf("<user>");
    expect(sysIdx).toBeGreaterThanOrEqual(0);
    expect(sentenceIdx).toBeGreaterThan(sysIdx);
    expect(sentenceIdx).toBeLessThan(userIdx);
  });

  it("puts the sentence first when there is no system message", () => {
    const out = formatNativeMcpPrompt([user("hi")], tools, true, "claude-opus-4.8", "streamhub");
    expect(out.indexOf("workspace_read")).toBeLessThan(out.indexOf("<user>"));
  });

  it("states it once for a brand-new session", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("read the file")], tools, true, "claude-auto", "streamhub");
    expect(out.split("workspace_read").length - 1).toBe(1);
  });

  it("repeats it right before the latest user message when the new thread carries earlier history", () => {
    const replayed: Message[] = [
      sys("s"),
      user("first task"),
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "[collapsed 1 tool call]" },
      { role: "assistant", content: "done" },
      user("latest task"),
    ];
    const out = formatNativeMcpPrompt(replayed, tools, true, "claude-auto", "streamhub");
    const first = out.indexOf("workspace_read");
    const second = out.indexOf("workspace_read", first + 1);
    expect(first).toBeLessThan(out.indexOf("first task"));
    expect(second).toBeGreaterThan(out.indexOf("[collapsed 1 tool call]"));
    expect(second).toBeLessThan(out.indexOf("latest task"));
    expect(out.split("workspace_read").length - 1).toBe(2);
  });

  it("does not repeat it on a continuation turn", () => {
    const history: Message[] = [sys("s"), user("a"), { role: "assistant", content: "b" }, user("c")];
    const out = formatNativeMcpPrompt(history, tools, false, "claude-auto", "streamhub");
    expect(out).not.toContain("workspace_read");
  });
});

describe("replay discovery sentence (M365_NATIVE_REPLAY_DISCOVERY)", () => {
  const on = { M365_NATIVE_REPLAY_DISCOVERY: "1" };
  const replayed: Message[] = [
    sys("s"),
    user("first task"),
    { role: "assistant", content: "done" },
    user("latest task"),
  ];
  const render = (isFirst: boolean, reason: string | undefined, env: Record<string, string | undefined>) =>
    formatNativeMcpPrompt(replayed, tools, isFirst, "claude-auto", "streamhub", false, replayDiscoveryApplies(isFirst, reason, env));
  const count = (s: string) => s.split(NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE).length - 1;

  it("changes nothing with the flag off", () => {
    for (const env of [{}, { M365_NATIVE_REPLAY_DISCOVERY: "0" }]) {
      expect(replayDiscoveryApplies(true, "history-without-pool", env)).toBe(false);
      expect(render(true, "history-without-pool", env)).toBe(formatNativeMcpPrompt(replayed, tools, true, "claude-auto", "streamhub"));
    }
  });

  it.each(["history-without-pool", "resolve-miss"])("appends it after the first-turn sentence in both places on a %s replay", (reason) => {
    const out = render(true, reason, on);
    expect(count(out)).toBe(2);
    const first = out.indexOf(NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE);
    const second = out.indexOf(NATIVE_MCP_REPLAY_DISCOVERY_SENTENCE, first + 1);
    // Directly after the first-turn sentence, which ends with "real result.".
    expect(out.slice(0, first).endsWith("real result. ")).toBe(true);
    expect(first).toBeLessThan(out.indexOf("first task"));
    expect(second).toBeGreaterThan(out.indexOf("done"));
    expect(second).toBeLessThan(out.indexOf("latest task"));
  });

  it("leaves a brand-new conversation (first-message) unchanged", () => {
    expect(replayDiscoveryApplies(true, "first-message", on)).toBe(false);
    expect(count(render(true, "first-message", on))).toBe(0);
  });

  it("leaves a later turn unchanged", () => {
    expect(replayDiscoveryApplies(false, "history-without-pool", on)).toBe(false);
    expect(count(render(false, "history-without-pool", on))).toBe(0);
  });
});

describe("formatNativeMcpPrompt continuation turns", () => {
  it("adds the continuation sentence on turn >= 1 for a model whose hint is on (streamhub)", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, "claude-opus-4.8", "streamhub");
    expect(out).toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
  });

  it("adds nothing extra on turn >= 1 for a model whose hint is off", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, "gpt-6-sol", "streamhub");
    expect(out).not.toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
    // Still renders the messages.
    expect(out).toContain("now grep");
  });

  it("adds nothing on chathub even for a model whose streamhub hint is on", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, "claude-opus-4.8", "chathub");
    expect(out).not.toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
  });
});

describe("formatNativeMcpPrompt model framing (M365_NATIVE_MODEL_FRAMING)", () => {
  // Keep the global framing override out of the way so the model default decides.
  beforeEach(() => {
    vi.stubEnv("M365_FRAMING_VARIANT", "");
    vi.stubEnv("M365_FRAMING_FILE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const msgs = [sys("you are helpful"), user("read the file")];

  it("keeps the <system> wrapper with the flag off", () => {
    vi.stubEnv("M365_NATIVE_MODEL_FRAMING", "0");
    const out = formatNativeMcpPrompt(msgs, tools, true, "claude-auto", "streamhub");
    expect(out).toContain("<system>");
    expect(out).toContain("</system>");
    expect(out).not.toContain("<harness_system_prompt>");
  });

  it.each(["claude-auto", "claude-opus-4.8", "claude-sonnet", "gpt-6-sol"])(
    "uses the model's own wrapper (not <system>) with the flag on for %s",
    (model) => {
      vi.stubEnv("M365_NATIVE_MODEL_FRAMING", "1");
      const out = formatNativeMcpPrompt(msgs, tools, true, model, "streamhub");
      expect(out).toContain("<harness_system_prompt>");
      expect(out).not.toContain("<system>");
    },
  );

  it("keeps <system> with the flag on for a model whose default is baseline", () => {
    vi.stubEnv("M365_NATIVE_MODEL_FRAMING", "1");
    const out = formatNativeMcpPrompt(msgs, tools, true, "gpt-5.5", "streamhub");
    expect(out).toContain("<system>");
    expect(out).not.toContain("<harness_system_prompt>");
  });
});

describe("disengage gate: exported prompt strings stay soft", () => {
  const banned = /\b(only|never|must|always)\b/i;
  // Common imperative verbs that, at the start of a sentence, read as an order.
  const imperativeVerbs = ["call", "run", "use", "read", "do", "emit", "write", "send", "list", "make", "stop", "report", "return", "find"];
  const sentenceInitialImperative = new RegExp(`(^|[.!?]\\s+)(${imperativeVerbs.join("|")})\\b`, "i");

  it("has no upper-case words and none of the banned imperatives", () => {
    for (const s of NATIVE_MCP_PROMPT_STRINGS) {
      expect(s, `banned word in: ${s}`).not.toMatch(banned);
      // No all-upper-case word of two or more letters.
      expect(s, `upper-case word in: ${s}`).not.toMatch(/\b[A-Z]{2,}\b/);
    }
  });

  it("opens no sentence with an imperative verb (reads as context, not an order)", () => {
    for (const s of NATIVE_MCP_PROMPT_STRINGS) {
      expect(s, `sentence-initial imperative in: ${s}`).not.toMatch(sentenceInitialImperative);
    }
    // The guard itself catches an imperative opener.
    expect("Call the tool now.").toMatch(sentenceInitialImperative);
    expect("First, run the command. Read the file.").toMatch(sentenceInitialImperative);
  });
});
