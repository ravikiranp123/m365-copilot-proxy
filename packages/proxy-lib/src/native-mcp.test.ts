import { afterEach, describe, expect, it, vi } from "vitest";
import { McpToolBridge } from "./mcp-bridge.js";
import {
  handleNativeMcpCompletion,
  isNativeMcpEnabled,
  nativeMcpAgentId,
  toNativeTools,
  trailingToolResults,
  type NativeConvState,
} from "./native-mcp.js";
import type { CopilotStream } from "@m365-copilot/core";
import type { Message } from "@m365-copilot/core";

const AGENT = "T_guid.copilotHarnessAgent";

describe("native MCP flag", () => {
  it("is off when unset and names the agent id when set", () => {
    expect(isNativeMcpEnabled({})).toBe(false);
    expect(nativeMcpAgentId({})).toBeUndefined();
    expect(isNativeMcpEnabled({ M365_NATIVE_MCP_AGENT_ID: AGENT })).toBe(true);
    expect(nativeMcpAgentId({ M365_NATIVE_MCP_AGENT_ID: ` ${AGENT} ` })).toBe(AGENT);
  });
});

describe("toNativeTools", () => {
  it("maps OpenAI tools to MCP tools, defaulting a missing schema", () => {
    expect(toNativeTools([
      { type: "function", function: { name: "read", description: "r", parameters: { type: "object", properties: { p: { type: "string" } } } } },
      { type: "function", function: { name: "noparams" } },
    ])).toEqual([
      { name: "read", description: "r", inputSchema: { type: "object", properties: { p: { type: "string" } } } },
      { name: "noparams", description: undefined, inputSchema: { type: "object", properties: {} } },
    ]);
  });
});

describe("trailingToolResults", () => {
  it("collects a trailing run of tool messages", () => {
    const msgs: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "tool", tool_call_id: "c1", content: "A" },
      { role: "tool", tool_call_id: "c2", content: "B" },
    ];
    expect(trailingToolResults(msgs).map((m) => m.tool_call_id)).toEqual(["c1", "c2"]);
  });
  it("is empty when the last message is not a tool result", () => {
    expect(trailingToolResults([{ role: "user", content: "hi" }])).toEqual([]);
  });
});

// A fake CopilotStream: yields scripted deltas, then ends.
function fakeStream(deltas: string[]): CopilotStream {
  const stream = (async function* () {
    for (const d of deltas) yield d;
  })() as unknown as CopilotStream;
  (stream as { result?: { value?: string } }).result = { value: "Success" };
  (stream as { fullText?: string }).fullText = deltas.join("");
  return stream;
}

async function readSse(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((b) => b.replace(/^data: /, "").trim())
    .filter((b) => b && b !== "[DONE]")
    .map((b) => JSON.parse(b));
}

describe("handleNativeMcpCompletion", () => {
  afterEach(() => vi.restoreAllMocks());

  function conv(stream: CopilotStream): { state: NativeConvState; runNative: ReturnType<typeof vi.fn> } {
    const runNative = vi.fn(async () => stream);
    const state: NativeConvState = {
      session: { conversationId: "cid-1", turnCount: 0, runNative },
      sentMessageCount: 0,
      nativeTurn: null,
    };
    return { state, runNative };
  }

  it("streams the model's text and ends on stop when no tool is called", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = conv(fakeStream(["Hello", " world"]));
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "hi" }], tools: [] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    const chunks = await readSse(res);
    const content = chunks.map((c) => (c.choices as any)[0].delta.content).filter(Boolean).join("");
    expect(content).toBe("Hello world");
    expect((chunks[chunks.length - 1].choices as any)[0].finish_reason).toBe("stop");
    expect(state.nativeTurn).toBeNull();
  });

  it("emits a tool_calls chunk when the model calls a tool, and holds the turn", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    // The stream yields text then idles (never ends), as a held M365 turn does.
    const idleStream = (async function* () {
      yield "working";
      await new Promise(() => {});
    })() as unknown as CopilotStream;
    const { state } = conv(idleStream);
    // handleNativeMcpCompletion runs startTurn synchronously before returning the
    // Response, so the turn is open once it resolves; park the call then.
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    const callResult = bridge.parkCall("cid-1", { callId: "call_abc", name: "read", arguments: { path: "/x" } });
    const chunks = await readSse(res);
    const toolChunk = chunks.find((c) => (c.choices as any)[0].delta.tool_calls);
    expect(toolChunk).toBeDefined();
    expect((toolChunk!.choices as any)[0].delta.tool_calls[0].function.name).toBe("read");
    expect((chunks[chunks.length - 1].choices as any)[0].finish_reason).toBe("tool_calls");
    expect(state.nativeTurn).not.toBeNull();
    // The parked call is still pending.
    expect(state.nativeTurn!.pendingCall?.callId).toBe("call_abc");
    void callResult;
  });

  it("resolves the parked call on a continuation request and resumes streaming", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    // Stream that yields one delta then waits for an external resolve to continue.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const resumeStream = (async function* () {
      yield "before";
      await gate;
      yield "after";
    })() as unknown as CopilotStream;
    (resumeStream as { result?: { value?: string } }).result = { value: "Success" };
    const { state } = conv(resumeStream);

    // Turn 1: open, then park a call once the turn is open.
    const res1 = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    const parked = bridge.parkCall("cid-1", { callId: "call_abc", name: "read", arguments: {} });
    await readSse(res1);
    expect(state.nativeTurn!.pendingCall?.callId).toBe("call_abc");

    // Turn 2: the client returns the tool result.
    const res2P = handleNativeMcpCompletion(
      {
        messages: [
          { role: "user", content: "read it" },
          { role: "assistant", content: "before", tool_calls: [{ id: "call_abc", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_abc", content: "file contents" },
        ],
      },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    // The bridge got the result; let the model stream its final answer.
    expect(await parked).toEqual({ content: [{ type: "text", text: "file contents" }] });
    release();
    const chunks = await readSse(await res2P);
    const content = chunks.map((c) => (c.choices as any)[0].delta.content).filter(Boolean).join("");
    expect(content).toContain("after");
    expect(state.nativeTurn).toBeNull();
  });

  it("returns a 502 upstream_empty_response (non-stream) when the turn is empty", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = conv(fakeStream([]));
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "hi" }], tools: [], stream: false },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    expect(res.status).toBe(502);
    const body = await res.json() as { error?: { type?: string } };
    expect(body.error?.type).toBe("upstream_empty_response");
    expect(state.nativeTurn).toBeNull();
  });

  it("streams an error chunk when the turn is empty (chunk mode)", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = conv(fakeStream([]));
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "hi" }], tools: [] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", streamErrors: "chunk" },
    );
    const chunks = await readSse(res);
    const errChunk = chunks.find((c) => (c as { error?: { type?: string } }).error);
    expect(errChunk).toBeDefined();
    expect((errChunk as { error: { type: string } }).error.type).toBe("upstream_empty_response");
    // No content delta was streamed.
    const content = chunks.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
    expect(content).toBe("");
    expect(state.nativeTurn).toBeNull();
  });

  it("streams the reason as text when the turn is empty (text mode)", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = conv(fakeStream([]));
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "hi" }], tools: [] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", streamErrors: "text" },
    );
    const chunks = await readSse(res);
    const content = chunks.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
    expect(content).toMatch(/empty response/i);
    expect((chunks[chunks.length - 1].choices as any)[0].finish_reason).toBe("stop");
    expect(state.nativeTurn).toBeNull();
  });
});
