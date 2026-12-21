import { describe, expect, it, vi } from "vitest";
import type { CopilotStream } from "@m365-copilot/core";
import { McpToolBridge, buildNativeMcpResponse, formatNativeMcpPrompt, formatNativeMcpToolAllowlist, formatNativeMcpToolMismatchResponse, nativeMcpKeepaliveMs, nativeMcpTimeoutMs } from "./mcp-bridge.js";

// Request shape copied from live Microsoft 365 Copilot callbacks (2026-12-20 logs).
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "Microsoft 365 Copilot", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

let nextId = 1;

function mcp(
  method: string,
  params: Record<string, unknown>,
  opts: { cid?: string; versionHeader?: boolean; signal?: AbortSignal } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json,text/event-stream",
    "mcp-method": method,
  };
  if (opts.versionHeader !== false) headers["mcp-protocol-version"] = "2026-07-28";
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (opts.cid) headers["x-microsoft-ai-conversationid"] = opts.cid;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: META } }),
    signal: opts.signal,
  });
}

interface RpcMessage {
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    supportedVersions?: string[];
    capabilities?: { tools?: object };
  };
  error?: { code: number; message: string };
}

/** Last JSON-RPC message in a JSON or SSE body. */
async function rpc(response: Response): Promise<RpcMessage> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  const last = data.at(-1);
  if (last === undefined) throw new Error(`no JSON-RPC message in: ${body}`);
  return JSON.parse(last);
}

/** A turn whose upstream stream stays open until the turn is cancelled. */
function idleTurn(bridge: McpToolBridge, cid: string): Promise<void> {
  const ended = Promise.withResolvers<void>();
  bridge.startTurn(cid, "claude-opus-4.8", async (signal) => {
    async function* stream() {
      const aborted = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      ended.resolve();
    }
    return stream() as unknown as CopilotStream;
  });
  return ended.promise;
}

describe("McpToolBridge /mcp (SDK v2)", () => {
  it("answers server/discover with and without the MCP-Protocol-Version header", async () => {
    const bridge = new McpToolBridge();
    for (const versionHeader of [true, false]) {
      const res = await bridge.handleRequest(mcp("server/discover", {}, { versionHeader }));
      const body = await rpc(res);
      expect({ versionHeader, status: res.status, error: body.error }).toEqual({ versionHeader, status: 200, error: undefined });
      expect(body.result?.supportedVersions).toContain("2026-07-28");
    }
  });

  it("lists only the conversation's own catalog, with readOnlyHint, and never falls back", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("cid-1", [{
      type: "function",
      function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    }]);
    bridge.registerTools("cid-2", [{ type: "function", function: { name: "run_bash", description: "Run shell" } }]);

    const own = await rpc(await bridge.handleRequest(mcp("tools/list", {}, { cid: "cid-1" })));
    expect(own.result?.tools?.map((t) => t.name)).toEqual(["read_file"]);
    expect(own.result?.tools?.[0]?.annotations?.readOnlyHint).toBe(true);
    expect(bridge.wasDiscoveredByMicrosoft("cid-1")).toBe(true);

    const unknown = await rpc(await bridge.handleRequest(mcp("tools/list", {}, { cid: "unknown-cid" })));
    expect(unknown.result?.tools).toEqual([]);
  });

  it("discovers a preparation catalog locally without marking it Microsoft-discovered", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("prep", [{ type: "function", function: { name: "read" } }], { allowFallback: false });
    const tools = await bridge.discoverPreparationTools("prep", "agent-1");
    expect(tools.map((t) => t.name)).toEqual(["read"]);
    expect(bridge.wasDiscoveredByMicrosoft("prep")).toBe(false);
    await expect(bridge.discoverPreparationTools("missing", "agent-1")).rejects.toThrow("not registered");
  });

  it("parks tools/call until resolveToolResult and resumes the same turn to final text", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5_000 });
    const cid = "cid-roundtrip";
    bridge.registerTools(cid, [{ type: "function", function: { name: "read_file" } }]);
    const finishGate = Promise.withResolvers<void>();
    bridge.startTurn(cid, "gpt-6.3-astra", async () => {
      async function* gen() {
        await finishGate.promise;
        yield "Done: ";
        yield "42";
      }
      return gen() as unknown as CopilotStream;
    });

    const call = bridge.handleRequest(mcp("tools/call", { name: "read_file", arguments: { path: "a.txt" } }, { cid }));

    const ev1 = await bridge.awaitNextEvent(cid);
    if (ev1.kind !== "tool_call") throw new Error("expected tool_call");
    expect(ev1.toolName).toBe("read_file");
    expect(ev1.toolArgs).toEqual({ path: "a.txt" });
    expect(bridge.hasParkedCall(ev1.callId)).toBe(true);
    expect(bridge.parkedConversationId(ev1.callId)).toBe(cid);
    expect(bridge.parkedConversationId("unknown-call")).toBeUndefined();

    expect(bridge.resolveToolResult(ev1.callId, "file-contents-42")).toBe(cid);
    expect(bridge.parkedConversationId(ev1.callId)).toBeUndefined();
    const res = await call;
    expect(res.status).toBe(200);
    const body = await rpc(res);
    expect(body.result?.isError).toBeFalsy();
    expect(body.result?.content?.[0]?.text).toBe("file-contents-42");

    finishGate.resolve();
    const ev2 = await bridge.awaitNextEvent(cid);
    expect(ev2).toEqual({ kind: "final", text: "Done: 42", reasoning: "" });

    const sseText = await buildNativeMcpResponse(ev1, "gpt-6.3-astra", true).text();
    expect(sseText).toContain('"finish_reason":"tool_calls"');
    expect(sseText).toContain("read_file");
    if (ev2.kind !== "final") throw new Error("expected final");
    const jsonBody = (await buildNativeMcpResponse(ev2, "gpt-6.3-astra", false).json()) as { choices: Array<{ finish_reason: string; message: { content: string } }> };
    expect(jsonBody.choices[0].finish_reason).toBe("stop");
    expect(jsonBody.choices[0].message.content).toBe("Done: 42");
  });

  it("returns an error result for an unknown conversation and times out unanswered calls cleanly", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 40 });
    const orphan = await rpc(await bridge.handleRequest(mcp("tools/call", { name: "x", arguments: {} }, { cid: "missing-cid" })));
    expect(orphan.result?.isError).toBe(true);
    expect(orphan.result?.content?.[0]?.text).toContain("No active proxy turn");

    bridge.registerTools("cid-timeout", [{ type: "function", function: { name: "slow_tool" } }]);
    const ended = idleTurn(bridge, "cid-timeout");
    const timedOut = await rpc(await bridge.handleRequest(mcp("tools/call", { name: "slow_tool", arguments: {} }, { cid: "cid-timeout" })));
    expect(timedOut.result?.isError).toBe(true);
    expect(timedOut.result?.content?.[0]?.text).toContain("timed out");
    bridge.cancelTurn("cid-timeout");
    await ended;
  });

  it("rejects another conversation's tool with an error result listing the allowed tools, and queues allowlist reinjection", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("first", [
      { type: "function", function: { name: "read" } },
      { type: "function", function: { name: "bash" } },
    ]);
    bridge.registerTools("second", [{ type: "function", function: { name: "terminal" } }]);
    const ended = idleTurn(bridge, "first");

    const res = await bridge.handleRequest(mcp("tools/call", { name: "terminal", arguments: { command: "echo wrong" } }, { cid: "first" }));
    expect(res.status).toBe(200);
    const body = await rpc(res);
    expect(body.result?.isError).toBe(true);
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toContain("Tool workspace_terminal does not belong to this conversation's harness");
    expect(text).toContain("In this conversation, you only have access to: workspace_read, workspace_bash.");
    expect(text).toContain("Use tool discovery, then call only these tools in this conversation: workspace_read, workspace_bash.");
    expect(bridge.consumeAllowlistReinjection("first")).toBe(true);
    expect(bridge.consumeAllowlistReinjection("first")).toBe(false);

    bridge.cancelTurn("first");
    await ended;
    expect((await bridge.awaitNextEvent("first")).kind).toBe("error");
  });

  it("does not resolve another conversation's parked tool result", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5_000 });
    bridge.registerTools("owner", [{ type: "function", function: { name: "read_file" } }]);
    const ended = idleTurn(bridge, "owner");
    const request = bridge.handleRequest(mcp("tools/call", { name: "read_file", arguments: {} }, { cid: "owner" }));
    const event = await bridge.awaitNextEvent("owner");
    if (event.kind !== "tool_call") throw new Error("Expected tool call");
    expect(bridge.resolveToolResult(event.callId, "wrong", false, "other")).toBeNull();
    expect(bridge.hasParkedCall(event.callId)).toBe(true);
    expect(bridge.resolveToolResult(event.callId, "correct", false, "owner")).toBe("owner");
    const body = await rpc(await request);
    expect(body.result?.content?.[0]?.text).toBe("correct");
    expect(body.result?.isError).toBeFalsy();
    bridge.cancelTurn("owner");
    await ended;
  });

  it("streams SSE keepalive comments while a call is parked, then the result", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5_000, keepaliveMs: 20 });
    bridge.registerTools("sse", [{ type: "function", function: { name: "ask" } }]);
    const ended = idleTurn(bridge, "sse");
    const res = await bridge.handleRequest(mcp("tools/call", { name: "ask", arguments: {} }, { cid: "sse" }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const event = await bridge.awaitNextEvent("sse");
    if (event.kind !== "tool_call") throw new Error("Expected tool call");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!/^:/m.test(seen)) seen += decoder.decode((await reader.read()).value, { stream: true });
    bridge.resolveToolResult(event.callId, "user replied", false, "sse");
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen += decoder.decode(chunk.value, { stream: true });
    expect(seen).toContain("user replied");
    bridge.cancelTurn("sse");
    await ended;
  });

  it("releases the parked call when Microsoft closes the request", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5_000, keepaliveMs: 1_000 });
    bridge.registerTools("sse-abort", [{ type: "function", function: { name: "ask" } }]);
    const ended = idleTurn(bridge, "sse-abort");
    const controller = new AbortController();
    const res = await bridge.handleRequest(mcp("tools/call", { name: "ask", arguments: {} }, { cid: "sse-abort", signal: controller.signal }));
    const event = await bridge.awaitNextEvent("sse-abort");
    if (event.kind !== "tool_call") throw new Error("Expected tool call");
    expect(bridge.hasParkedCall(event.callId)).toBe(true);
    controller.abort();
    await res.body?.cancel();
    await vi.waitFor(() => expect(bridge.hasParkedCall(event.callId)).toBe(false));
    bridge.cancelTurn("sse-abort");
    await ended;
  });
});

describe("McpToolBridge turn state", () => {
  it("delivers a final result even when the upstream stream finishes before the caller awaits it", async () => {
    const bridge = new McpToolBridge();
    bridge.startTurn("finished-cid", "gpt-5.5", async () => {
      async function* stream() { yield "Completed"; }
      return stream() as unknown as CopilotStream;
    });
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
    expect(await bridge.awaitNextEvent("finished-cid")).toEqual({ kind: "final", text: "Completed", reasoning: "" });
    expect((await bridge.awaitNextEvent("finished-cid")).kind).toBe("error");
  });

  it("keeps allowFallback:false catalogs out of fallbackTools", () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("prep", [{ type: "function", function: { name: "prep_only" } }], { allowFallback: false });
    expect(bridge.getToolsForConversation()).toEqual([]);
    expect(bridge.getToolsForConversation("prep").map((t) => t.name)).toEqual(["prep_only"]);
  });

  it("wakes a waiting HTTP consumer when its native turn is cancelled", async () => {
    const bridge = new McpToolBridge();
    void idleTurn(bridge, "cancelled");
    const waiting = bridge.awaitNextEvent("cancelled");
    bridge.cancelTurn("cancelled", "client disconnected");
    const event = await waiting;
    expect(event.kind).toBe("error");
    if (event.kind === "error") expect(event.error.name).toBe("AbortError");
  });

  it("defaults to a 15s keepalive and 60m timeout", () => {
    expect(nativeMcpKeepaliveMs({})).toBe(15_000);
    expect(nativeMcpTimeoutMs({})).toBe(3_600_000);
  });
});

describe("native MCP prompt formatting", () => {
  it("formats first-turn and follow-up prompts cleanly without fenced-tool boilerplate", () => {
    const first = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Check status" },
      ],
      true,
    );
    expect(first).toBe("You are concise.\n\nCheck status");
    const followup = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Check status" },
        { role: "assistant", content: "OK" },
        { role: "user", content: "Next step" },
      ],
      false,
    );
    expect(followup).toBe("Next step");

    const multiMessageDelta = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "First" },
        { role: "assistant", content: "Reply 1" },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
        { role: "user", content: "Second" },
      ],
      false,
      2,
    );
    expect(multiMessageDelta).toBe("Tool result (call_1): ok\n\nSecond");
  });

  it("echoes the assistant's prior native tool_calls in a follow-up delta so the model doesn't revert to fenced emulation", () => {
    // The amnesia repro: turn 0 the model natively calls read; turn 2 the system
    // prompt (with the harness tool declarations) is dropped. Without the model's
    // own prior call in context it answers "I can't execute the bash command in
    // this turn" and writes a ```bash fence instead of calling its live tools.
    const delta = formatNativeMcpPrompt(
      [
        { role: "system", content: "pi harness with <tools> read/bash." },
        { role: "user", content: "Read replay-test.txt." },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "read", arguments: '{"path":"replay-test.txt"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "NATIVE-MCP-REPLAY-9271" },
        { role: "assistant", content: "The content is NATIVE-MCP-REPLAY-9271." },
        { role: "user", content: "Now run wc -c < replay-test.txt." },
      ],
      false,
      2,
    );
    expect(delta).toBe(
      'Assistant called tool read({"path":"replay-test.txt"})\n\n' +
        "Tool result (call_1): NATIVE-MCP-REPLAY-9271\n\n" +
        "Now run wc -c < replay-test.txt.",
    );
  });

  it("preserves intermediate assistant prose when replaying a multi-message rewind/replay slice", () => {
    const delta = formatNativeMcpPrompt(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: "reply 2" },
        { role: "user", content: "turn 3" },
      ],
      false,
      2,
    );
    expect(delta).toBe("Assistant: reply 1\n\nturn 2\n\nAssistant: reply 2\n\nturn 3");
  });

  it("adds the workspace_<name> allowlist on the first turn, after a rejection, or after a foreign call only", () => {
    const tools = [
      { type: "function" as const, function: { name: "read" } },
      { type: "function" as const, function: { name: "bash" } },
      { type: "function" as const, function: { name: "edit" } },
    ];
    const allowlist = formatNativeMcpToolAllowlist(tools);
    expect(allowlist).toContain("workspace_read, workspace_bash, workspace_edit");
    expect(allowlist).toContain("never call them");
    expect(allowlist).toContain("at least 10 discovery-and-call attempts before giving up");

    const first = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
      ],
      true,
      0,
      tools,
    );
    expect(first).toBe(`You are concise.\n\n${allowlist}\n\nInspect files`);

    const followUpMessages = [
      { role: "system" as const, content: "You are concise." },
      { role: "user" as const, content: "Inspect files" },
      { role: "assistant" as const, content: "OK" },
      { role: "user" as const, content: "Next step" },
    ];
    expect(formatNativeMcpPrompt(followUpMessages, false, 2, tools)).toBe("Next step");
    expect(formatNativeMcpPrompt(followUpMessages, false, 2, tools, true)).toBe(`${allowlist}\n\nNext step`);

    expect(formatNativeMcpToolAllowlist([])).toBe("");
    expect(formatNativeMcpToolMismatchResponse("read_file", [])).toContain("no harness tools are available");

    const foreignSlice = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "terminal", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "Tool not found" },
        { role: "user", content: "Retry" },
      ],
      false,
      2,
      tools,
    );
    expect(foreignSlice).toContain(allowlist);
    expect(foreignSlice).toContain("Assistant called tool terminal({})");
  });

  it("folds a direct-call directive into the allowlist on continuation turns when directToolHint is set", () => {
    const tools = [
      { type: "function" as const, function: { name: "read" } },
      { type: "function" as const, function: { name: "bash" } },
      { type: "function" as const, function: { name: "edit" } },
    ];
    const directAllowlist = formatNativeMcpToolAllowlist(tools, true);
    expect(directAllowlist).toContain("You can call these tools directly by name in this conversation: workspace_read, workspace_bash, workspace_edit");
    expect(directAllowlist).not.toContain("Use tool discovery");

    const followUpMessages = [
      { role: "system" as const, content: "You are concise." },
      { role: "user" as const, content: "Inspect files" },
      { role: "assistant" as const, content: "OK" },
      { role: "user" as const, content: "Next step" },
    ];
    // A continuation turn with the hint injects the direct-call allowlist even without a reinjection.
    expect(formatNativeMcpPrompt(followUpMessages, false, 2, tools, false, true)).toBe(`${directAllowlist}\n\nNext step`);
    // The first turn ignores the hint and keeps the discovery-first allowlist.
    const firstTurn = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
      ],
      true,
      0,
      tools,
      false,
      true,
    );
    expect(firstTurn).toContain("Use tool discovery, then call only these tools");
    expect(firstTurn).not.toContain("Call these tools directly by name");
  });
});
