import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpToolBridge } from "./mcp-bridge.js";
import {
  STEER_INTERJECTION_PREFIX,
  handleNativeMcpCompletion,
  isNativeMcpEnabled,
  nativeCallLimit,
  nativeMcpAgentId,
  nativeTurnPrompt,
  nativePrimeApplies,
  rolloverReplay,
  toNativeTools,
  trailingToolResults,
  tryNativeTurn,
  type NativeConvState,
} from "./native-mcp.js";
import { NATIVE_MCP_CONTINUATION_SENTENCE, nativeHandoverNote } from "./mcp-prompt.js";
import { ChainOfThoughtComposer, EXCEL_AGENT, OfficeAgentSession, WORD_AGENT, type ClientTools, type CopilotStream } from "@m365-copilot/core";
import type { Message } from "@m365-copilot/core";

const AGENT = "T_guid.copilotHarnessAgent";

// Priming runs one extra M365 turn on a new conversation for claude-auto and
// Sonnet 5.5 on StreamHub; the single-stream mocks below would feed it. It is
// off here and tested on its own ("native MCP priming").
beforeEach(() => vi.stubEnv("M365_NATIVE_PRIME_FIRST_TURN", "0"));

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

  function conv(stream: CopilotStream, cid = "cid-1"): { state: NativeConvState; runNative: ReturnType<typeof vi.fn> } {
    const runNative = vi.fn(async () => stream);
    const state: NativeConvState = {
      session: { conversationId: cid, turnCount: 0, runNative },
      sentMessageCount: 0,
      nativeTurn: null,
      activeRequests: 0,
      lastReply: null,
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

  // F1: pool bookkeeping — activeRequests held across the SSE pump, lastReply set.
  it("holds activeRequests up across the stream and clears it only when the SSE ends", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = conv(fakeStream(["Hello", " world"]));
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "hi" }], tools: [] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    // The Response has returned but the stream has not been drained: still in flight.
    expect(state.activeRequests).toBe(1);
    await readSse(res);
    expect(state.activeRequests).toBe(0);
    // A text turn records its trimmed text as lastReply.
    expect(state.lastReply).toBe("Hello world");
  });

  it("records the tool-call id as lastReply when the turn holds for a tool call", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const idleStream = (async function* () { yield "working"; await new Promise(() => {}); })() as unknown as CopilotStream;
    const { state } = conv(idleStream);
    const res = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    bridge.parkCall("cid-1", { callId: "call_zzz", name: "read", arguments: {} });
    await readSse(res);
    expect(state.lastReply).toBe("call_zzz");
    expect(state.activeRequests).toBe(0);
  });

  // F1 end-to-end: two sessions sharing the same opener each hold their own turn.
  it("keeps two conversations' bookkeeping independent", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const idle = () => (async function* () { yield "w"; await new Promise(() => {}); })() as unknown as CopilotStream;
    const a = conv(idle(), "cid-a");
    const b = conv(idle(), "cid-b");
    const toolReq = { messages: [{ role: "user" as const, content: "read it" }], tools: [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }] };
    const resA = await handleNativeMcpCompletion(toolReq, a.state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    const resB = await handleNativeMcpCompletion(toolReq, b.state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    bridge.parkCall("cid-a", { callId: "call_a", name: "read", arguments: {} });
    bridge.parkCall("cid-b", { callId: "call_b", name: "read", arguments: {} });
    await Promise.all([readSse(resA), readSse(resB)]);
    expect(a.state.lastReply).toBe("call_a");
    expect(b.state.lastReply).toBe("call_b");
    expect(a.state.nativeTurn!.pendingCall?.callId).toBe("call_a");
    expect(b.state.nativeTurn!.pendingCall?.callId).toBe("call_b");
  });

  // F2: a fresh turn cancels the old unfinished turn before starting the new one.
  it("cancels and aborts the previous held turn when a fresh turn starts", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const idle = (async function* () { yield "a"; await new Promise(() => {}); })() as unknown as CopilotStream;
    const { state } = conv(idle);
    const res1 = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    bridge.parkCall("cid-1", { callId: "call_old", name: "read", arguments: {} });
    await readSse(res1);
    const held = state.nativeTurn!;
    expect(held.abort.signal.aborted).toBe(false);

    // A new tool request with NO trailing tool result is a fresh turn: it must
    // cancel + abort the held one.
    state.session.runNative = vi.fn(async () => fakeStream(["fresh"]));
    const res2 = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "different" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    expect(held.isFinished).toBe(true);
    expect(held.abort.signal.aborted).toBe(true);
    await readSse(res2);
  });

  // F3: a client abort aborts the upstream turn's signal.
  it("aborts the upstream turn when the client disconnects", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const idle = (async function* () { yield "a"; await new Promise(() => {}); })() as unknown as CopilotStream;
    const ac = new AbortController();
    let passedSignal: AbortSignal | undefined;
    const state: NativeConvState = {
      session: { conversationId: "cid-1", turnCount: 0, runNative: async (_t, _m, signal) => { passedSignal = signal; return idle; } },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const resP = handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", signal: ac.signal },
    );
    await resP;
    expect(passedSignal?.aborted).toBe(false);
    ac.abort();
    expect(passedSignal?.aborted).toBe(true);
  });

  // F4: a fresh turn in an existing conversation sends only the new messages.
  it("sends only the new messages on a fresh turn in an existing conversation", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const run = vi.fn(async (_text: string) => fakeStream(["ok"]));
    const state: NativeConvState = {
      session: { conversationId: "cid-1", turnCount: 1, nativeTurnCount: 1, runNative: run },
      sentMessageCount: 2, nativeTurn: null, activeRequests: 0, lastReply: "earlier",
    };
    const msgs = [
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "earlier" },
      { role: "user" as const, content: "two" },
    ];
    const res = await handleNativeMcpCompletion({ messages: msgs, tools: [] }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    await readSse(res);
    const prompt = run.mock.calls[0][0] as string;
    expect(prompt).toContain("<user>\ntwo\n</user>");
    expect(prompt).not.toContain("<user>\none\n</user>");
  });

  it("replays the whole history on the first turn of a conversation", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const run = vi.fn(async (_text: string) => fakeStream(["ok"]));
    const state: NativeConvState = {
      session: { conversationId: "cid-1", turnCount: 0, runNative: run },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "one" }, { role: "user", content: "two" }], tools: [] }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    await readSse(res);
    const prompt = run.mock.calls[0][0] as string;
    expect(prompt).toContain("one");
    expect(prompt).toContain("two");
  });

  // F6: trailing tool results with no matching held call start a fresh turn.
  it("treats trailing tool results that match no held call as a fresh turn", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const idle = (async function* () { yield "a"; await new Promise(() => {}); })() as unknown as CopilotStream;
    const { state } = conv(idle);
    const res1 = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    bridge.parkCall("cid-1", { callId: "call_held", name: "read", arguments: {} });
    await readSse(res1);
    const held = state.nativeTurn!;

    // A request whose trailing tool result names a DIFFERENT call id: fresh turn.
    const run2 = vi.fn(async () => fakeStream(["fresh"]));
    state.session.runNative = run2;
    const res2 = await handleNativeMcpCompletion(
      { messages: [{ role: "user", content: "x" }, { role: "assistant", content: "", tool_calls: [{ id: "call_other", function: { name: "read", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_other", content: "r" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    expect(held.isFinished).toBe(true);
    expect(run2).toHaveBeenCalledTimes(1);
    await readSse(res2);
  });

  // Restart / lost-turn replay: after a proxy restart the pool is empty, so the
  // ConversationState is brand new (no nativeTurn, sentMessageCount 0, no native
  // turns yet). A request whose trailing message is a tool result for a call this
  // process never parked must start a FRESH conversation, replay the WHOLE history
  // (firstTurn path), and not error.
  it("replays the full history on a fresh conversation when a tool result has no parked call (proxy restart)", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const run = vi.fn(async (_text: string) => fakeStream(["answer after replay"]));
    // A freshly-resolved conversation from an empty pool: nothing held, nothing sent.
    const state: NativeConvState = {
      session: { conversationId: "cid-restart", turnCount: 0, nativeTurnCount: 0, runNative: run },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const messages = [
      { role: "user" as const, content: "open sentinel.txt and read it" },
      { role: "assistant" as const, content: "", tool_calls: [{ id: "call_lost", function: { name: "read", arguments: "{}" } }] },
      { role: "tool" as const, tool_call_id: "call_lost", content: "file contents" },
    ];
    const res = await handleNativeMcpCompletion(
      { messages, tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] },
      state,
      { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" },
    );
    const chunks = await readSse(res);
    // It ran a fresh turn (no held turn existed to resolve), streaming the answer.
    expect(run).toHaveBeenCalledTimes(1);
    const prompt = run.mock.calls[0][0] as string;
    // The WHOLE history is replayed (firstTurn), including the opener and the tool result.
    expect(prompt).toContain("open sentinel.txt");
    expect(prompt).toContain("file contents");
    const content = chunks.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
    expect(content).toContain("answer after replay");
    // No error: the stream finished on stop, not an upstream error.
    expect((chunks[chunks.length - 1].choices as any)[0].finish_reason).toBe("stop");
    expect(state.nativeTurn).toBeNull();
  });
});

describe("native tools on an Office app's agent", () => {
  afterEach(() => vi.unstubAllEnvs());

  /** A stream that never ends, as a turn held on a tool call doesn't. */
  const held = () => (async function* () { await new Promise(() => {}); })() as unknown as CopilotStream;
  const tools = [{ type: "function", function: { name: "read_file", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
  const body = { messages: [{ role: "user", content: "read a.txt" }] as Message[], tools };

  it("takes an (excel) tool request on a Claude-family entry only with M365_EXCEL_NATIVE_TOOLS on, never a GPT entry's or Word's", () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const ctx = (app: typeof EXCEL_AGENT, model = "auto") => {
      const session = new OfficeAgentSession(app, { saveHistory: true });
      session.runNative = vi.fn(async () => held());
      const conv = { session, sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null } as NativeConvState;
      return { bridge, chat: false, hasTools: true, conv, body, model, responseModel: `${model}(${app.backend})` };
    };
    expect(tryNativeTurn(ctx(EXCEL_AGENT))).toBeNull();
    vi.stubEnv("M365_EXCEL_NATIVE_TOOLS", "1");
    const excel = ctx(EXCEL_AGENT);
    expect(tryNativeTurn(excel)).not.toBeNull();
    expect(excel.conv.officeNative).toBe(true);
    expect(tryNativeTurn(ctx(EXCEL_AGENT, "claude-opus-5"))).not.toBeNull();
    expect(tryNativeTurn(ctx(EXCEL_AGENT, "gpt-5.6"))).toBeNull();
    expect(tryNativeTurn(ctx(WORD_AGENT))).toBeNull();
  });

  it("hands the turn the client's tools with no sentence about finding them, and a call of one goes to the client as tool_calls and back as its result", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const runNative = vi.fn(async (_prompt: string, _model: string, _signal?: AbortSignal, _turn?: { clientTools?: ClientTools }) => held());
    const state: NativeConvState = { session: { conversationId: "cid-x", turnCount: 0, nativeTurnCount: 0, runNative }, officeNative: true, sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null };
    const res = await handleNativeMcpCompletion(body, state, { bridge, model: "auto", responseModel: "auto(excel)" });
    const [prompt, , , turn] = runNative.mock.calls[0];
    expect(prompt).toContain("read a.txt");
    expect(prompt).not.toContain("workspace_");
    expect(turn?.clientTools?.tools).toEqual(toNativeTools(tools));
    const result = turn!.clientTools!.call({ callId: "call-1", name: "read_file", arguments: { path: "a.txt" } });
    type Chunk = { choices: Array<{ delta: { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }; finish_reason?: string | null }> };
    const chunks = (await readSse(res)) as unknown as Chunk[];
    const call = chunks.map((c) => c.choices[0].delta.tool_calls).find(Boolean)?.[0];
    expect(call).toMatchObject({ id: "call-1", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } });
    expect(chunks[chunks.length - 1].choices[0].finish_reason).toBe("tool_calls");
    expect(state.nativeTurn?.callLimit).toBe(0);
    // The client's next request carries the result: the held call gets it.
    expect(state.nativeTurn!.resolvePending([{ type: "text", text: "alpha" }])).toBe(true);
    await expect(result).resolves.toEqual({ content: [{ type: "text", text: "alpha" }] });
  });
});

describe("a native turn that ends without a reply", () => {
  const empty = (result: { value: string; errorCode?: string; message?: string }) => {
    const stream = fakeStream([]);
    (stream as { result?: unknown }).result = result;
    return stream;
  };
  const run = (stream: CopilotStream) => handleNativeMcpCompletion(
    { messages: [{ role: "user", content: "hi" }], tools: [], stream: false },
    { session: { conversationId: "cid-e", turnCount: 0, runNative: async () => stream }, sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null },
    { bridge: new McpToolBridge({ timeoutMs: 1000 }), model: "claude-opus-5.5", responseModel: "claude-opus-5.5(excel)" },
  );

  it("is answered with what its result says: a refused model is a 403, not an empty reply", async () => {
    const res = await run(empty({ value: "Forbidden", errorCode: "anthropic_data_retention_unavailable", message: "Excel's agent doesn't serve Opus 5.5 to the signed-in account." }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ type: "permission_error", code: "model_not_served", param: "anthropic_data_retention_unavailable", message: expect.stringContaining("doesn't serve Opus 5.5") });
  });

  it("names the agent's failure, and a turn that says Success stays the generic empty reply", async () => {
    const failed = await run(empty({ value: "InternalError", errorCode: "AgentDisengaged", message: "Something went wrong." }));
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toMatchObject({ type: "upstream_error", code: "AgentDisengaged" });
    const silent = await run(empty({ value: "Success" }));
    expect(silent.status).toBe(502);
    expect((await silent.json()).error.type).toBe("upstream_empty_response");
  });
});

describe("native MCP chain of thought", () => {
  afterEach(() => { vi.restoreAllMocks(); delete process.env.M365_NO_REASONING; });

  type Step = string | { thought: string; id: string } | { call: string };
  const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];

  // A native turn whose stream plays `steps`: text deltas, CoT snapshots fed
  // through the session's ChainOfThoughtComposer into the turn's onReasoning (as
  // session.ts does), and tool calls parked on the bridge. `early` is a snapshot
  // M365 sends before runNative returns, before the NativeTurn exists.
  function cotTurn(bridge: McpToolBridge, steps: Step[], early?: { thought: string; id: string }) {
    const composer = new ChainOfThoughtComposer();
    let onReasoning: ((d: string, id?: string) => void) | undefined;
    const think = (s: { thought: string; id: string }) => {
      const piece = composer.add(s.id, s.thought);
      if (piece) onReasoning?.(piece, s.id);
    };
    const stream = (async function* () {
      for (const s of steps) {
        if (typeof s === "string") yield s;
        else if ("thought" in s) think(s);
        else {
          bridge.parkCall("cid-cot", { callId: s.call, name: "read", arguments: {} });
          await new Promise(() => {});
        }
      }
    })() as unknown as CopilotStream;
    (stream as { result?: { value?: string } }).result = { value: "Success" };
    const runNative = vi.fn(async (_t: string, _m?: string, _s?: AbortSignal, turn?: { onReasoning?: (d: string, id?: string) => void }) => {
      onReasoning = turn?.onReasoning;
      if (early) think(early);
      return stream;
    });
    const state: NativeConvState = {
      session: { conversationId: "cid-cot", turnCount: 0, nativeTurnCount: 0, runNative },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    return { state, composer };
  }

  const delta = (c: Record<string, unknown>) => (c.choices as Array<{ delta: Record<string, any> }>)[0].delta;

  it("streams each new piece of the cumulative CoT as reasoning_content, before the answer", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state, composer } = cotTurn(bridge, [
      { thought: "I am asked", id: "m1" },
      { thought: "I am asked", id: "m1" },
      { thought: "I am asked about effort.", id: "m1" },
      { thought: "Answer briefly.", id: "m2" },
      "Hello",
      " world",
    ], { thought: "I", id: "m1" });
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "hi" }], tools }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    const chunks = await readSse(res);
    const pieces = chunks.map((c) => delta(c).reasoning_content).filter((r): r is string => r !== undefined);
    expect(pieces).toEqual(["I", " am asked", " about effort.", "\n\nAnswer briefly."]);
    expect(pieces.join("")).toBe(composer.text);
    const firstContent = chunks.findIndex((c) => delta(c).content);
    const lastReasoning = chunks.map((c) => delta(c).reasoning_content !== undefined).lastIndexOf(true);
    expect(lastReasoning).toBeLessThan(firstContent);
    expect(chunks.map((c) => delta(c).content).filter(Boolean).join("")).toBe("Hello world");
  });

  it("streams the CoT ahead of a tool_calls chunk", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = cotTurn(bridge, [{ thought: "Read the file first.", id: "m1" }, { call: "call_cot" }]);
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "read it" }], tools }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    const chunks = await readSse(res);
    const reasoningAt = chunks.findIndex((c) => delta(c).reasoning_content === "Read the file first.");
    const callAt = chunks.findIndex((c) => delta(c).tool_calls);
    expect(reasoningAt).toBeGreaterThan(-1);
    expect(reasoningAt).toBeLessThan(callAt);
    state.nativeTurn?.cancel("test over");
  });

  it("returns the whole CoT as message.reasoning_content when not streaming", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state, composer } = cotTurn(bridge, [{ thought: "Think", id: "m1" }, { thought: "Think hard.", id: "m1" }, "ok"], { thought: "T", id: "m1" });
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "hi" }], tools, stream: false }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    const body = await res.json() as { choices: Array<{ message: { content: string; reasoning_content?: string } }> };
    expect(body.choices[0].message.content).toBe("ok");
    expect(body.choices[0].message.reasoning_content).toBe("Think hard.");
    expect(composer.text).toBe("Think hard.");
  });

  it("leaves the CoT out with M365_NO_REASONING=1, still counting thinking blocks", async () => {
    process.env.M365_NO_REASONING = "1";
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const { state } = cotTurn(bridge, [{ thought: "secret", id: "m1" }, { thought: "more", id: "m2" }, { call: "call_q" }]);
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "hi" }], tools }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    const chunks = await readSse(res);
    expect(chunks.some((c) => delta(c).reasoning_content !== undefined)).toBe(false);
    expect(state.nativeTurn!.thinkingBlocks).toBe(2);
    state.nativeTurn!.cancel("test over");
  });
});

describe("native MCP steering (queued interjections)", () => {
  afterEach(() => vi.restoreAllMocks());

  // Open a held native turn parked on one tool call. The stream stays open until
  // `release()` lets it yield its final answer. Returns the live state.
  async function openHeld(bridge: McpToolBridge, callId = "call_held", model = "claude-opus-4.8") {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const stream = (async function* () { yield "working "; await gate; yield "done"; })() as unknown as CopilotStream;
    (stream as any).result = { value: "Success" };
    const captured: { onReasoning?: (d: string, id?: string) => void } = {};
    const run = vi.fn(async (_t: string, _m?: string, _s?: AbortSignal, turn?: { onReasoning?: (d: string, id?: string) => void }) => { captured.onReasoning = turn?.onReasoning; return stream; });
    const state: NativeConvState = {
      session: { conversationId: "cid-s", turnCount: 0, nativeTurnCount: 0, runNative: run },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    const res1 = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "read the file" }], tools }, state, { bridge, model, responseModel: model });
    bridge.parkCall("cid-s", { callId, name: "read", arguments: {} });
    await readSse(res1);
    expect(state.nativeTurn!.pendingCall?.callId).toBe(callId);
    return { state, release, run, tools, captured };
  }

  const toolResult = (callId: string, content: string): Message => ({ role: "tool", tool_call_id: callId, content });
  const userMsg = (text: string): Message => ({ role: "user", content: text });

  // Test 1: a trailing [toolResult, user] is a continuation — resolvePending runs,
  // the user is queued in heldInterjections, the turn is NOT cancelled.
  it("recognises a continuation when a user interjection trails the tool result, and queues it", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, release } = await openHeld(bridge);
    const parked2 = bridge.parkCall("cid-s", { callId: "ignored", name: "read", arguments: {} });
    void parked2;
    const held = state.nativeTurn!;

    const res2 = handleNativeMcpCompletion({
      messages: [userMsg("read the file"), { role: "assistant", content: "", tool_calls: [{ id: "call_held", function: { name: "read", arguments: "{}" } }] }, toolResult("call_held", "contents"), userMsg("You have 1 orchestration message.")],
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
    }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    // The held turn continued (same object), the interjection was captured, nothing cancelled.
    expect(state.nativeTurn).toBe(held);
    expect(state.heldInterjections?.map((m) => m.content)).toEqual(["You have 1 orchestration message."]);
    expect(held.isFinished).toBe(false);
    release();
    await readSse(await res2);
  });

  // Rollover: at M365_NATIVE_TURN_CALL_LIMIT the held call gets a placeholder (not
  // an error the model could retry), the held turn stops, and the real result opens
  // a fresh turn on the same session with the continuation sentence.
  it("rolls a turn over to a fresh one at the tool-call limit, carrying the result", async () => {
    // The held turn opens its conversation, so the first-turn limit applies.
    vi.stubEnv("M365_NATIVE_FIRST_TURN_CALL_LIMIT", "3");
    try {
      const bridge = new McpToolBridge({ timeoutMs: 5000 });
      const { state, run } = await openHeld(bridge);
      const held = state.nativeTurn!;
      held.toolCallsCompleted = 2; // this result is the 3rd
      const resolveSpy = vi.spyOn(held, "resolvePending");
      run.mockImplementation(async () => (async function* () { yield "next"; })() as unknown as CopilotStream);
      const res2 = await handleNativeMcpCompletion({
        messages: [userMsg("read the file"), { role: "assistant", content: "", tool_calls: [{ id: "call_held", function: { name: "read", arguments: "{}" } }] }, toolResult("call_held", "the contents")],
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
      }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
      const sse = JSON.stringify(await readSse(res2));
      expect(JSON.stringify(resolveSpy.mock.calls[0][0])).toContain("its output arrives at the start of the next turn");
      expect(held.isFinished).toBe(true);
      expect(state.nativeTurn).not.toBe(held);
      expect(run).toHaveBeenCalledTimes(2);
      const prompt = run.mock.calls[1][0] as string;
      expect(prompt).toContain("the contents");
      expect(prompt).toContain("workspace_read");
      expect(prompt).toContain("stay available directly as workspace tools");
      expect(sse).toContain("next");
      expect(sse).toContain("Started a fresh M365 turn");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("marks both sides of a rollover and states the limit (handover note, on by default)", async () => {
    vi.stubEnv("M365_NATIVE_FIRST_TURN_CALL_LIMIT", "3");
    try {
      const bridge = new McpToolBridge({ timeoutMs: 5000 });
      const { state, run } = await openHeld(bridge);
      const firstPrompt = run.mock.calls[0][0] as string;
      expect(firstPrompt).toContain("after 3 tool calls in one turn");
      expect(firstPrompt).toContain("[turn-handover]");
      const held = state.nativeTurn!;
      held.toolCallsCompleted = 2;
      const resolveSpy = vi.spyOn(held, "resolvePending");
      run.mockImplementation(async () => (async function* () { yield "next"; })() as unknown as CopilotStream);
      const res2 = await handleNativeMcpCompletion({
        messages: [userMsg("read the file"), { role: "assistant", content: "", tool_calls: [{ id: "call_held", function: { name: "read", arguments: "{}" } }] }, toolResult("call_held", "the contents")],
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
      }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      await readSse(res2);
      expect(JSON.stringify(resolveSpy.mock.calls[0][0])).toContain("[turn-handover]");
      const prompt = run.mock.calls[1][0] as string;
      expect(prompt).toMatch(/\[turn-handover\] This is the output of the call that was running at the handover; it ran once\. The tools are available again in this turn[^\n]*\nthe contents/);
      // The note says the tools come back and the task is not to be given up.
      expect(prompt).toContain("the tools are not lost or switched off");
      expect(prompt).toContain("instead of being given up");
      // The rolled-over turn states its own limit (99 after the first turn).
      expect(prompt).toContain("after 99 tool calls in one turn");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the held turn below the limit", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, release, run } = await openHeld(bridge, "call_held", "claude-auto");
    const held = state.nativeTurn!;
    expect(held.callLimit).toBe(19); // claude-auto's first StreamHub turn (M365 cuts it at 20)
    held.toolCallsCompleted = 17; // this result is the 18th
    const res2 = handleNativeMcpCompletion({
      messages: [userMsg("read the file"), toolResult("call_held", "contents")],
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
    }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    expect(state.nativeTurn).toBe(held);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await readSse(await res2);
  });

  // Test 2: a trailing all-tool continuation (no user) is unchanged — no steering.
  it("leaves an all-tool continuation unchanged (no interjection queued)", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, release } = await openHeld(bridge);
    const res2 = handleNativeMcpCompletion({
      messages: [userMsg("read the file"), { role: "assistant", content: "", tool_calls: [{ id: "call_held", function: { name: "read", arguments: "{}" } }] }, toolResult("call_held", "contents")],
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
    }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    expect(state.heldInterjections ?? []).toEqual([]);
    expect(state.steer ?? null).toBeNull();
    release();
    await readSse(await res2);
  });

  // Release after 2 tool calls: a held interjection is folded into the tool result
  // once 2 calls have completed on the held turn since it was queued (default).
  it("releases the interjection into the tool result after 2 completed tool calls", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state } = await openHeld(bridge); // held turn parked on call_held, 0 completed
    const held = state.nativeTurn!;
    const resolveSpy = vi.spyOn(held, "resolvePending");
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];

    // Continuation #1 resolves call_held (→ 1 completed), queues "steer me" with a
    // snapshot of toolCallsAtQueue=0. 1-0 < 2, so the note is NOT folded in yet.
    handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_held", "r1"), userMsg("steer me")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    expect(JSON.stringify(resolveSpy.mock.calls[0][0])).not.toContain("steer me");
    expect(state.heldInterjections?.length).toBe(1);

    // The held turn parks a second call; continuation #2 resolves it (→ 2 completed).
    // 2-0 >= 2 → release: the note is folded into this tool result.
    bridge.parkCall("cid-s", { callId: "call_2", name: "read", arguments: {} });
    held.pendingCall = { callId: "call_2", name: "read", arguments: {} };
    handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_2", "r2")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    expect(JSON.stringify(resolveSpy.mock.calls[resolveSpy.mock.calls.length - 1][0])).toContain("steer me");
    expect(state.heldInterjections).toEqual([]);
  });

  // Rule c: the turn ENDS while an interjection is still queued → a sub-turn opens
  // for the interjection plus the finished answer as context, streamed on the same
  // SSE as one continuous response; no bare-interjection turn is ever sent.
  it("opens a sub-turn for the interjection when the turn ends, on the same SSE", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const held = await openHeld(bridge); // first turn parked on call_held, gated
    // When the first turn is continued with a tool result and then ENDS, release
    // opens a sub-turn; point runNative at the sub-turn's stream.
    const subStream = (async function* () { yield "On the orchestration message: I checked it."; })() as unknown as CopilotStream;
    (subStream as any).result = { value: "Success" };
    const subRun = vi.fn(async (_t: string) => subStream);
    (held.state.session as any).runNative = subRun;
    // Keep rule d (timeout) from firing: release here is rule c (turn end).
    const old = process.env.M365_NATIVE_STEER_HOLD_MS;
    process.env.M365_NATIVE_STEER_HOLD_MS = "999999";
    try {
      const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
      const res2P = handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_held", "contents"), userMsg("You have 1 orchestration message.")], tools }, held.state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      held.release(); // the held turn streams "done" then ends (no further parked call)
      const chunks = await readSse(await res2P);
      const content = chunks.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
      expect(content).toContain("done");          // the held turn's final delta
      expect(content).toContain("I checked it");  // the sub-turn answering the interjection
      expect((chunks[chunks.length - 1].choices as any)[0].finish_reason).toBe("stop");
      // The sub-turn's prompt carried the interjection and the finished answer as context.
      const subPrompt = subRun.mock.calls[0][0] as string;
      expect(subPrompt).toContain("You have 1 orchestration message.");
      expect(subPrompt).toContain("done");
      expect(held.state.nativeTurn).toBeNull();
    } finally {
      if (old === undefined) delete process.env.M365_NATIVE_STEER_HOLD_MS; else process.env.M365_NATIVE_STEER_HOLD_MS = old;
    }
  });

  // P2-3: a sub-turn (rule c) that streams NOTHING, after the main turn already
  // streamed its answer, must end the response with finish_reason stop — not an
  // empty-upstream-reply error, since content was already delivered on this SSE.
  it("ends with stop (no empty-response error) when a sub-turn after streamed content is empty", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const held = await openHeld(bridge); // first turn parked on call_held, gated
    // The sub-turn produces no text and no tool call: an empty upstream reply.
    const emptySub = (async function* () { /* nothing */ })() as unknown as CopilotStream;
    (emptySub as { result?: { value?: string } }).result = { value: "Success" };
    const subRun = vi.fn(async (_t: string) => emptySub);
    (held.state.session as { runNative?: unknown }).runNative = subRun;
    const old = process.env.M365_NATIVE_STEER_HOLD_MS;
    process.env.M365_NATIVE_STEER_HOLD_MS = "999999";
    try {
      const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
      const res2P = handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_held", "contents"), userMsg("You have 1 orchestration message.")], tools }, held.state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      held.release(); // the held turn streams "done" then ends, opening the empty sub-turn
      const chunks = await readSse(await res2P);
      const content = chunks.map((c) => (c.choices as Array<{ delta?: { content?: string } }>)?.[0]?.delta?.content).filter(Boolean).join("");
      expect(content).toContain("done"); // the main turn's streamed answer, preserved
      // No empty-response error chunk was emitted.
      expect(chunks.some((c) => "error" in c)).toBe(false);
      const last = chunks[chunks.length - 1].choices as Array<{ finish_reason?: string }>;
      expect(last[0].finish_reason).toBe("stop");
      expect(held.state.nativeTurn).toBeNull();
    } finally {
      if (old === undefined) delete process.env.M365_NATIVE_STEER_HOLD_MS; else process.env.M365_NATIVE_STEER_HOLD_MS = old;
    }
  });

  // Rule b: release after the thinking-block threshold (default 3) accumulates
  // since the interjection was queued. A thinking block is one distinct CoT
  // message id: the model restates one block across many deltas (same id), which
  // must count once — so many deltas of 2 ids are 2 blocks, not 2 → not released.
  it("releases the interjection after 3 thinking blocks, counted by distinct message id", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, captured } = await openHeld(bridge);
    const held = state.nativeTurn!;
    const resolveSpy = vi.spyOn(held, "resolvePending");
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    // A high tool-call threshold and hold so only the thinking rule can fire.
    const oldTC = process.env.M365_NATIVE_STEER_TOOL_CALLS;
    const oldH = process.env.M365_NATIVE_STEER_HOLD_MS;
    process.env.M365_NATIVE_STEER_TOOL_CALLS = "99";
    process.env.M365_NATIVE_STEER_HOLD_MS = "999999";
    try {
      // Continuation #1 resolves the held call and queues the interjection
      // (thinkingAtQueue = 0). Still held.
      handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_held", "r1"), userMsg("steer by thinking")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      expect(JSON.stringify(resolveSpy.mock.calls[0][0])).not.toContain("steer by thinking");
      expect(state.heldInterjections?.length).toBe(1);

      // Two CoT messages, each restated over several deltas (same id): that is 2
      // blocks, below the threshold of 3 — a delta-counter would wrongly see 5+.
      captured.onReasoning!("a", "mid-1");
      captured.onReasoning!("ab", "mid-1");
      captured.onReasoning!("abc", "mid-1");
      captured.onReasoning!("b", "mid-2");
      captured.onReasoning!("bb", "mid-2");
      expect(held.thinkingBlocks).toBe(2);
      bridge.parkCall("cid-s", { callId: "call_2", name: "read", arguments: {} });
      held.pendingCall = { callId: "call_2", name: "read", arguments: {} };
      handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_2", "r2")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      expect(JSON.stringify(resolveSpy.mock.calls[resolveSpy.mock.calls.length - 1][0])).not.toContain("steer by thinking");
      expect(state.heldInterjections?.length).toBe(1);

      // A 3rd distinct CoT message: 3 - 0 >= 3 → the next continuation folds it in.
      captured.onReasoning!("c", "mid-3");
      expect(held.thinkingBlocks).toBe(3);
      bridge.parkCall("cid-s", { callId: "call_3", name: "read", arguments: {} });
      held.pendingCall = { callId: "call_3", name: "read", arguments: {} };
      handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_3", "r3")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      expect(JSON.stringify(resolveSpy.mock.calls[resolveSpy.mock.calls.length - 1][0])).toContain("steer by thinking");
      expect(state.heldInterjections).toEqual([]);
    } finally {
      if (oldTC === undefined) delete process.env.M365_NATIVE_STEER_TOOL_CALLS; else process.env.M365_NATIVE_STEER_TOOL_CALLS = oldTC;
      if (oldH === undefined) delete process.env.M365_NATIVE_STEER_HOLD_MS; else process.env.M365_NATIVE_STEER_HOLD_MS = oldH;
    }
  });

  // Report test 7: the Disengage-repro shape. A held turn, then a continuation
  // carrying the tool result + the bare orchestration `<system-notice>` user
  // message. The held turn must CONTINUE (no cancel, no fresh runNative with only
  // the bare notice), so no isFirst=false bare-notice turn can reach M365.
  it("never sends the bare orchestration notice as its own turn", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, run } = await openHeld(bridge);
    const held = state.nativeTurn!;
    const callsBefore = run.mock.calls.length;
    const notice = "You have 1 orchestration message. Run `orca orchestration check --terminal term_x`.";
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    const res = handleNativeMcpCompletion({ messages: [userMsg("read the file"), { role: "assistant", content: "", tool_calls: [{ id: "call_held", function: { name: "read", arguments: "{}" } }] }, toolResult("call_held", "contents"), userMsg(notice)], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    // No new runNative: the held turn was continued, not restarted with the notice.
    expect(run.mock.calls.length).toBe(callsBefore);
    expect(held.isFinished).toBe(false);
    expect(state.heldInterjections?.map((m) => m.content)).toEqual([notice]);
    void res;
  });

  // Step 4: client abort during a hold with the grace window disabled — the held
  // turn is cancelled immediately, the queue dropped, and the cid forgotten.
  it("on client abort during a hold (no grace), cancels the turn and drops the queue", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const ac = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const stream = (async function* () { yield "working "; await gate; })() as unknown as CopilotStream;
    (stream as any).result = { value: "Success" };
    const state: NativeConvState = {
      session: { conversationId: "cid-ab", turnCount: 0, nativeTurnCount: 0, runNative: async () => stream },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    const old = process.env.M365_NATIVE_STEER_RESEND_GRACE_MS;
    process.env.M365_NATIVE_STEER_RESEND_GRACE_MS = "0"; // cancel immediately
    try {
      const res1 = await handleNativeMcpCompletion({ messages: [userMsg("read the file")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", signal: ac.signal });
      bridge.parkCall("cid-ab", { callId: "call_ab", name: "read", arguments: {} });
      await readSse(res1);
      const held = state.nativeTurn!;
      state.heldInterjections = [userMsg("queued note")];
      state.steer = { queuedAt: Date.now(), toolCallsAtQueue: 0, thinkingAtQueue: 0 };

      ac.abort();
      expect(held.isFinished).toBe(true);
      expect(state.nativeTurn).toBeNull();
      expect(state.heldInterjections).toEqual([]);
      expect(bridge.hasConversation("cid-ab")).toBe(false);
      release();
    } finally {
      if (old === undefined) delete process.env.M365_NATIVE_STEER_RESEND_GRACE_MS; else process.env.M365_NATIVE_STEER_RESEND_GRACE_MS = old;
    }
  });

  // Step 2: abort+resend. The client aborts the SSE (grace window opens), then
  // resends with only the interjection (no tool result). The parked call is kept
  // alive, resolved with the folded interjection, and the held turn continues.
  it("keeps the parked call alive across an abort+resend and folds in the interjection", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const ac = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const stream = (async function* () { yield "working "; await gate; yield " resumed"; })() as unknown as CopilotStream;
    (stream as any).result = { value: "Success" };
    const state: NativeConvState = {
      session: { conversationId: "cid-rs", turnCount: 0, nativeTurnCount: 0, runNative: async () => stream },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    const res1 = await handleNativeMcpCompletion({ messages: [userMsg("read the file")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", signal: ac.signal });
    bridge.parkCall("cid-rs", { callId: "call_rs", name: "read", arguments: {} });
    await readSse(res1);
    const held = state.nativeTurn!;
    const resolveSpy = vi.spyOn(held, "resolvePending");

    // Client aborts: the grace window opens (held turn NOT cancelled yet).
    ac.abort();
    expect(held.isFinished).toBe(false);
    expect(state.awaitingResend).toBeTruthy();

    // Resend within the window: only the interjection, no tool result.
    const res2P = handleNativeMcpCompletion({ messages: [userMsg("read the file"), userMsg("You have 1 orchestration message.")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    // The parked call was resolved with the folded interjection; the turn continues.
    expect(held.isFinished).toBe(false);
    expect(state.awaitingResend ?? null).toBeNull();
    expect(JSON.stringify(resolveSpy.mock.calls[0][0])).toContain("You have 1 orchestration message.");
    release();
    const chunks = await readSse(await res2P);
    const content = chunks.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
    expect(content).toContain("resumed");
  });

  // Release after the hold timeout, at a boundary (tool result), not mid-stream.
  it("releases the interjection at the next tool boundary after the hold timeout", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state } = await openHeld(bridge);
    const held = state.nativeTurn!;
    const resolveSpy = vi.spyOn(held, "resolvePending");
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    // Queue the interjection with a tiny hold so the timeout fires immediately.
    const old = process.env.M365_NATIVE_STEER_HOLD_MS;
    process.env.M365_NATIVE_STEER_HOLD_MS = "0";
    try {
      handleNativeMcpCompletion({ messages: [userMsg("x"), toolResult("call_held", "r1"), userMsg("late note")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
      const content = resolveSpy.mock.calls[0][0];
      expect(JSON.stringify(content)).toContain("late note");
      expect(state.heldInterjections).toEqual([]);
    } finally {
      if (old === undefined) delete process.env.M365_NATIVE_STEER_HOLD_MS; else process.env.M365_NATIVE_STEER_HOLD_MS = old;
    }
  });

  // P2-1: a held turn is cancelled (a fresh turn supersedes it) while an
  // interjection is still queued. The queued note must go into the FRESH turn's
  // prompt and the held steer state be cleared, so it can't replay after a later,
  // unrelated answer.
  it("carries a queued interjection into a superseding fresh turn and clears the held steer", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const { state, run } = await openHeld(bridge);
    const held = state.nativeTurn!;
    // Queue an interjection on the held turn without releasing it.
    state.heldInterjections = [userMsg("queued steer note")];
    state.steer = { queuedAt: Date.now(), toolCallsAtQueue: 0, thinkingAtQueue: 0 };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    // A fresh turn: a new opener with no tool result for the parked call and no
    // trailing-interjection resend shape (sentMessageCount stays, new first msg).
    state.sentMessageCount = 0;
    const res = await handleNativeMcpCompletion({ messages: [userMsg("a brand new task")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" });
    bridge.parkCall("cid-s", { callId: "call_fresh", name: "read", arguments: {} });
    await readSse(res);
    expect(held.isFinished).toBe(true); // the old turn was cancelled
    // The fresh turn's prompt carried the queued note (run #2 is the fresh turn).
    const freshPrompt = run.mock.calls[run.mock.calls.length - 1][0] as string;
    expect(freshPrompt).toContain("queued steer note");
    // The held steer state was cleared, so it can't replay later.
    expect(state.heldInterjections).toEqual([]);
    expect(state.steer ?? null).toBeNull();
  });

  // P2-4: a sub-turn (rule c), parked on its own tool call, gets the SAME abort
  // grace as the main turn: a client abort opens the resend window and leaves
  // conv.nativeTurn live, rather than cancelling immediately. Driven through the
  // real continuation→done→sub-turn path, with gates (no real-time waits).
  it("gives a sub-turn parked on a call the resend grace window on client abort", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    const ac = new AbortController();
    // Executor form: the target lib (ES2022) and Node 20 have no Promise.withResolvers.
    const gate = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const mainEnd = gate();
    const subIdle = gate(); // never resolved: the sub-turn idles, parked
    // Main turn: "working " (consumed on the first response), then — once released —
    // "done" and end, so its `done` with a queued interjection opens a sub-turn.
    const mainStream = (async function* () { yield "working "; await mainEnd.promise; yield "done"; })() as unknown as CopilotStream;
    (mainStream as { result?: { value?: string } }).result = { value: "Success" };
    // Sub-turn: a little text then idles, so it can be parked on a call.
    const subStream = (async function* () { yield "sub"; await subIdle.promise; })() as unknown as CopilotStream;
    (subStream as { result?: { value?: string } }).result = { value: "Success" };
    let call = 0;
    const subOpened = gate(); // resolved when the sub-turn's runNative is called (after its startTurn)
    const run = vi.fn(async () => {
      if (call++ === 0) return mainStream;
      subOpened.resolve();
      return subStream;
    });
    const state: NativeConvState = {
      session: { conversationId: "cid-sub", turnCount: 0, nativeTurnCount: 0, runNative: run },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    // 1) Open the main turn and park it on call_main (so step 2 is a continuation).
    const res1 = await handleNativeMcpCompletion({ messages: [userMsg("go")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", signal: ac.signal });
    bridge.parkCall("cid-sub", { callId: "call_main", name: "read", arguments: {} });
    await readSse(res1);
    // 2) Continuation: the tool result for call_main plus a trailing interjection.
    //    The interjection is queued (held, under the default thresholds); the main
    //    turn resumes. This response's SSE will carry the sub-turn.
    const res2 = await handleNativeMcpCompletion({ messages: [userMsg("go"), toolResult("call_main", "r"), userMsg("steer the sub-turn")], tools }, state, { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8", signal: ac.signal });
    // 3) Let the main turn end → rule c opens the sub-turn. Park its call only after
    //    its startTurn has run (openSubTurn calls startTurn before runNative), so the
    //    park isn't cleared by it. Draining res2's SSE drives the pump; it returns once
    //    the sub-turn parks (tool_calls closes the stream).
    mainEnd.resolve();
    await subOpened.promise;
    bridge.parkCall("cid-sub", { callId: "call_sub", name: "read", arguments: {} });
    await readSse(res2);
    const sub = state.nativeTurn!;
    expect(sub.pendingCall?.callId).toBe("call_sub"); // the sub-turn is held, parked
    // 4) Client abort: a parked sub-turn arms the grace window, not an immediate cancel.
    ac.abort();
    expect(sub.isFinished).toBe(false);
    expect(state.awaitingResend).toBeTruthy();
    subIdle.resolve();
  });
});

describe("disengage gate: steering wording stays soft", () => {
  const banned = /\b(only|never|must|always)\b/i;
  const imperativeVerbs = ["call", "run", "use", "read", "do", "emit", "write", "send", "list", "make", "stop", "report", "return", "find", "take"];
  const sentenceInitialImperative = new RegExp(`(^|[.!?]\\s+)(${imperativeVerbs.join("|")})\\b`, "i");

  it("the interjection prefix is descriptive, not imperative", () => {
    expect(STEER_INTERJECTION_PREFIX).not.toMatch(banned);
    expect(STEER_INTERJECTION_PREFIX).not.toMatch(/\b[A-Z]{2,}\b/);
    expect(STEER_INTERJECTION_PREFIX).not.toMatch(sentenceInitialImperative);
  });

  it("the sub-turn prompt (finished answer + interjection) carries no imperative framing", () => {
    // The sub-turn renders the finished answer and the interjection as a normal
    // conversation; the native path adds no imperative wrapper around them.
    const tools: any[] = [];
    const prompt = nativeTurnPrompt([{ role: "assistant", content: "I read the file." }, { role: "user", content: "and now?" }] as any, tools, false, "claude-opus-4.8");
    expect(prompt).not.toMatch(/\bMANDATORY\b/);
    expect(prompt).not.toMatch(/\bNEVER\b/);
    expect(prompt).not.toMatch(/\bMUST\b/);
  });
});

describe("nativeTurnPrompt continuation hint transport routing", () => {
  const msgs: Message[] = [
    { role: "system", content: "s" },
    { role: "user", content: "next step" },
  ];
  const tools = [{ name: "read", inputSchema: { type: "object", properties: {} } }];

  function withTransport(value: string | undefined, fn: () => void): void {
    const prev = process.env.M365_TRANSPORT;
    if (value === undefined) delete process.env.M365_TRANSPORT;
    else process.env.M365_TRANSPORT = value;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.M365_TRANSPORT;
      else process.env.M365_TRANSPORT = prev;
    }
  }

  it("uses StreamHub hint settings for claude-auto even when M365_TRANSPORT is unset", () => {
    withTransport(undefined, () => {
      expect(nativeTurnPrompt(msgs, tools, false, "claude-auto")).toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
      expect(nativeTurnPrompt(msgs, tools, false, "claude-opus-4.8")).not.toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
    });
  });

  it("uses StreamHub hint settings for both when M365_TRANSPORT=streamhub", () => {
    withTransport("streamhub", () => {
      expect(nativeTurnPrompt(msgs, tools, false, "claude-auto")).toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
      expect(nativeTurnPrompt(msgs, tools, false, "claude-opus-4.8")).toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
    });
  });

  it("uses StreamHub hint settings for claude-auto on an explicit chathub default", () => {
    withTransport("chathub", () => {
      expect(nativeTurnPrompt(msgs, tools, false, "claude-auto")).toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
      expect(nativeTurnPrompt(msgs, tools, false, "claude-opus-4.8")).not.toContain(NATIVE_MCP_CONTINUATION_SENTENCE);
    });
  });
});

describe("nativeCallLimit — per model and transport", () => {
  const env = {};

  it("rolls Chathub's 20-call models over at 19 on every turn", () => {
    for (const m of ["claude-opus-5.5", "claude-sonnet-5.5", "gpt-6.1-sol", "gpt-6-sol"]) {
      expect(nativeCallLimit(m, "chathub", true, env)).toBe(19);
      expect(nativeCallLimit(m, "chathub", false, env)).toBe(19);
    }
  });

  it("rolls claude-auto and Sonnet 5.5 over at 19 only on their first StreamHub turn", () => {
    for (const m of ["claude-auto", "claude-sonnet-5.5"]) {
      expect(nativeCallLimit(m, "streamhub", true, env)).toBe(19);
      expect(nativeCallLimit(m, "streamhub", false, env)).toBe(99);
    }
  });

  it("keeps 99 for models M365 serves 100 calls (StreamHub Opus 5.5 and GPT-6.1 Sol, GPT-6.2 Sol, unlisted)", () => {
    expect(nativeCallLimit("claude-opus-5.5", "streamhub", true, env)).toBe(99);
    expect(nativeCallLimit("gpt-6.1-sol", "streamhub", false, env)).toBe(99);
    expect(nativeCallLimit("gpt-6.2-sol", "chathub", false, env)).toBe(99);
    expect(nativeCallLimit("some-model", "chathub", true, env)).toBe(99);
  });

  it("lets the env limits override every model", () => {
    expect(nativeCallLimit("claude-sonnet-5.5", "chathub", false, { M365_NATIVE_TURN_CALL_LIMIT: "50" })).toBe(50);
    expect(nativeCallLimit("claude-auto", "streamhub", true, { M365_NATIVE_FIRST_TURN_CALL_LIMIT: "7" })).toBe(7);
    // An env turn limit also caps the first turn.
    expect(nativeCallLimit("some-model", "chathub", true, { M365_NATIVE_TURN_CALL_LIMIT: "5" })).toBe(5);
    // Both 0: no rollover at all.
    expect(nativeCallLimit("claude-sonnet-5.5", "chathub", true, { M365_NATIVE_TURN_CALL_LIMIT: "0", M365_NATIVE_FIRST_TURN_CALL_LIMIT: "0" })).toBe(0);
    // An invalid value falls back to the config.
    expect(nativeCallLimit("claude-sonnet-5.5", "chathub", false, { M365_NATIVE_TURN_CALL_LIMIT: "lots" })).toBe(19);
  });
});

describe("nativeHandoverNote", () => {
  it("is on by default with the turn's limit, off per env or for a turn that never rolls over", () => {
    expect(nativeHandoverNote(19, "claude-sonnet-5.5", "chathub", {})).toContain("after 19 tool calls in one turn");
    expect(nativeHandoverNote(99, "claude-auto", "streamhub", {})).toContain("[turn-handover]");
    expect(nativeHandoverNote(19, "claude-sonnet-5.5", "chathub", { M365_NATIVE_HANDOVER_NOTE: "0" })).toBeNull();
    expect(nativeHandoverNote(0, "claude-sonnet-5.5", "chathub", {})).toBeNull();
  });
});

describe("rolloverReplay", () => {
  const call = (id: string, path: string): Message => ({ role: "assistant", content: "", tool_calls: [{ id, function: { name: "read", arguments: JSON.stringify({ path }) } }] });
  const result = (id: string, content: string): Message => ({ role: "tool", tool_call_id: id, content });
  const msgs: Message[] = [
    { role: "user", content: "sum the files" },
    call("c1", "data/n001.txt"), result("c1", "111"),
    call("c2", "data/n002.txt"), result("c2", "222"),
    call("c3", "data/n003.txt"), result("c3", "333"),
  ];

  it("returns the held turn's earlier results, named, and not the last one", () => {
    const out = rolloverReplay(msgs, 1, 6, {});
    expect(out.map((m) => m.content)).toEqual(["111", "222"]);
    expect(out.every((m) => m.name === "workspace_read")).toBe(true);
  });

  it("keeps the newest results within the character budget, and 0 turns it off", () => {
    expect(rolloverReplay(msgs, 1, 6, { M365_NATIVE_ROLLOVER_REPLAY_CHARS: "3" }).map((m) => m.content)).toEqual(["222"]);
    expect(rolloverReplay(msgs, 1, 6, { M365_NATIVE_ROLLOVER_REPLAY_CHARS: "0" })).toEqual([]);
  });

  it("ignores results from before the held turn opened", () => {
    expect(rolloverReplay(msgs, 3, 6, {}).map((m) => m.content)).toEqual(["222"]);
  });

  it("renders replayed results with their call's path in the rolled-over prompt", () => {
    const toSend = [...rolloverReplay(msgs, 1, 6, {}), { ...msgs[6], name: "workspace_read" }];
    const prompt = nativeTurnPrompt(toSend, [{ name: "read", inputSchema: { type: "object", properties: {} } }], false, "claude-auto", true, false, [...toSend, ...msgs]);
    expect(prompt).toContain('path="data/n001.txt"');
    expect(prompt).toContain("111");
    expect(prompt).toContain('path="data/n003.txt"');
    expect(prompt).not.toContain("```");
  });
});

describe("native MCP cap backstop", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  // A held claude-opus-4.8 turn (limit 99, so no rollover) parked on one call,
  // with `completed` calls already done; the client's result is call completed+1,
  // and then M365 ends the turn with `finalText`.
  async function endTurnAfter(completed: number, finalText = "") {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    // The stream's `result` is what CopilotStream exposes after the turn ends.
    const stream = Object.assign((async function* () { yield "working "; await gate; if (finalText) yield finalText; })(), { result: { value: "Success" } }) as unknown as CopilotStream;
    const run = vi.fn(async (_text: string) => stream);
    const state: NativeConvState = {
      session: { conversationId: "cid-b", turnCount: 0, nativeTurnCount: 0, runNative: run },
      sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
    };
    const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
    const opts = { bridge, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" };
    const res1 = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "sum the files" }], tools }, state, opts);
    bridge.parkCall("cid-b", { callId: "call_last", name: "read", arguments: {} });
    await readSse(res1);
    state.nativeTurn!.toolCallsCompleted = completed;
    run.mockImplementation(async () => (async function* () { yield "continued"; })() as unknown as CopilotStream);
    const res2P = handleNativeMcpCompletion({
      messages: [{ role: "user", content: "sum the files" }, { role: "tool", tool_call_id: "call_last", content: "42" }],
      tools,
    }, state, opts);
    release();
    const sse = JSON.stringify(await readSse(await res2P));
    return { sse, run };
  }

  it("opens one continuation turn when M365 ends a turn at exactly 20 calls", async () => {
    const { sse, run } = await endTurnAfter(19);
    expect(run).toHaveBeenCalledTimes(2);
    const prompt = run.mock.calls[1][0] as string;
    expect(prompt).toContain("limit of 20 tool calls");
    expect(prompt).toContain("stay available directly as workspace tools");
    expect(sse).toContain("continued");
    expect(sse).toContain("M365 stopped tool calls after 20");
  });

  it("continues an empty 100-call turn instead of reporting an empty reply", async () => {
    const { sse, run } = await endTurnAfter(99);
    expect(run).toHaveBeenCalledTimes(2);
    expect(sse).toContain("continued");
    expect(sse).not.toContain("empty response");
  });

  it("leaves a turn that ended at another count alone", async () => {
    const { sse, run } = await endTurnAfter(20, "the answer");
    expect(run).toHaveBeenCalledTimes(1);
    expect(sse).toContain("the answer");
  });

  it("is off with M365_NATIVE_CAP_BACKSTOP=0", async () => {
    vi.stubEnv("M365_NATIVE_CAP_BACKSTOP", "0");
    const { run } = await endTurnAfter(19, "partial");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("native MCP priming", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("primes the models set to prime whose first turn M365 cuts off sooner", () => {
    const env = {};
    expect(nativePrimeApplies("claude-auto", "streamhub", env)).toBe(true);
    // Sonnet 5.5 is turn-budgeted: firstTurnStrategy rollover, no priming turn.
    expect(nativePrimeApplies("claude-sonnet-5.5", "streamhub", env)).toBe(false);
    // Same cut-off every turn (Chathub 20s) or none sooner: nothing to gain.
    expect(nativePrimeApplies("claude-sonnet-5.5", "chathub", env)).toBe(false);
    expect(nativePrimeApplies("claude-opus-5.5", "streamhub", env)).toBe(false);
    expect(nativePrimeApplies("gpt-6-sol", "streamhub", env)).toBe(true);
    expect(nativePrimeApplies("gpt-6-sol", "chathub", env)).toBe(false);
    expect(nativePrimeApplies("claude-auto", "streamhub", { M365_NATIVE_PRIME_FIRST_TURN: "0" })).toBe(false);
    expect(nativePrimeApplies("claude-opus-5.5", "streamhub", { M365_NATIVE_PRIME_FIRST_TURN: "1" })).toBe(true);
  });

  const tools = [{ type: "function" as const, function: { name: "read", parameters: { type: "object", properties: {} } } }];
  const fresh = (run: NativeConvState["session"]["runNative"]): NativeConvState => ({
    session: { conversationId: "cid-p", turnCount: 0, nativeTurnCount: 0, runNative: run },
    sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null,
  });
  const reply = (text: string) => Object.assign((async function* () { yield text; })(), { result: { value: "Success" } }) as unknown as CopilotStream;

  it("runs a tool-free priming turn first, then the request under the normal limit", async () => {
    vi.stubEnv("M365_NATIVE_PRIME_FIRST_TURN", "");
    const run = vi.fn(async (text: string) => reply(text.includes("opens the conversation") ? "ready" : "the answer"));
    const state = fresh(run);
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "read the files" }], tools }, state, { bridge: new McpToolBridge({ timeoutMs: 5000 }), model: "claude-auto", responseModel: "claude-auto" });
    const sse = JSON.stringify(await readSse(res));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toContain("opens the conversation");
    const prompt = run.mock.calls[1][0];
    expect(prompt).toContain("read the files");
    expect(prompt).toContain("workspace_read"); // still the first-turn discovery sentence
    expect(sse).toContain("the answer");
    expect(sse).not.toContain("ready");
  });

  it("gives the primed request the later-turn limit, an unprimed one the first-turn limit", async () => {
    vi.stubEnv("M365_NATIVE_PRIME_FIRST_TURN", "");
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = () => Object.assign((async function* () { yield "working "; await gate; })(), { result: { value: "Success" } }) as unknown as CopilotStream;
    const run = vi.fn(async (text: string) => (text.includes("opens the conversation") ? reply("ready") : held()));
    const state = fresh(run);
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "go" }], tools }, state, { bridge, model: "claude-auto", responseModel: "claude-auto" });
    bridge.parkCall("cid-p", { callId: "c1", name: "read", arguments: {} });
    await readSse(res);
    expect(state.nativeTurn!.callLimit).toBe(99);
    release();
  });

  it("sends the request unprimed when the priming turn fails", async () => {
    vi.stubEnv("M365_NATIVE_PRIME_FIRST_TURN", "");
    const run = vi.fn(async (text: string) => {
      if (text.includes("opens the conversation")) throw new Error("PerUserThrottled");
      return reply("the answer");
    });
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "go" }], tools }, fresh(run), { bridge: new McpToolBridge({ timeoutMs: 5000 }), model: "claude-auto", responseModel: "claude-auto" });
    expect(JSON.stringify(await readSse(res))).toContain("the answer");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not prime a conversation that already ran a native turn", async () => {
    vi.stubEnv("M365_NATIVE_PRIME_FIRST_TURN", "1");
    const run = vi.fn(async () => reply("the answer"));
    const state = fresh(run);
    state.sentMessageCount = 2;
    const res = await handleNativeMcpCompletion({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }], tools }, state, { bridge: new McpToolBridge({ timeoutMs: 5000 }), model: "claude-auto", responseModel: "claude-auto" });
    await readSse(res);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
