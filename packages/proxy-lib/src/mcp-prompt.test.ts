import { describe, expect, it } from "vitest";
import {
  NATIVE_MCP_PROMPT_STRINGS,
  formatNativeMcpPrompt,
  nativeMcpToolNames,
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
});

describe("formatNativeMcpPrompt continuation turns", () => {
  const hint = "call that tool directly by its exposed name";

  it("names the tools and the wrapper fallback on turn >= 1 for a model whose hint is on (streamhub)", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, "claude-opus-5.5", "streamhub");
    expect(out).toContain("directly by name in this conversation: workspace_read, workspace_bash,");
    expect(out).toContain(hint);
  });

  it("adds nothing extra on turn >= 1 for a model whose hint is off", () => {
    for (const model of ["gpt-6-sol", "claude-sonnet-4.6", "claude-sonnet-5.5"]) {
      const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, model, "streamhub");
      expect(out, model).not.toContain(hint);
      expect(out).toContain("now grep");
    }
  });

  it("adds nothing on chathub even for a model whose streamhub hint is on", () => {
    const out = formatNativeMcpPrompt([sys("s"), user("now grep")], tools, false, "claude-opus-4.8", "chathub");
    expect(out).not.toContain(hint);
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
