import { describe, expect, it, vi } from "vitest";
import type { CopilotStream } from "@m365-copilot/core";
import { McpToolBridge, allowlistFraming, allowlistMismatchIsError, buildNativeMcpResponse, formatNativeMcpPrompt, formatNativeMcpToolAllowlist, formatNativeMcpToolMismatchResponse, nativeMcpCacheTtlMs, nativeMcpKeepaliveMs, nativeMcpSseMode, nativeMcpTimeoutMs } from "./mcp-bridge.js";

function postMcp(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("McpToolBridge", () => {
  it("handles MCP 2026-07-28 server/discover, legacy initialize, notifications, and unknown methods", async () => {
    const bridge = new McpToolBridge();

    const discover = await bridge.handleRequest(
      postMcp({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      }),
    );
    expect(discover.status).toBe(200);
    expect(discover.headers.get("MCP-Protocol-Version")).toBe("2026-07-28");
    const dJson = (await discover.json()) as { result: { resultType: string; supportedVersions: string[]; capabilities: { tools: object } } };
    expect(dJson.result.resultType).toBe("complete");
    expect(dJson.result.supportedVersions).toContain("2026-07-28");
    expect(dJson.result.capabilities.tools).toBeDefined();

    const init = await bridge.handleRequest(
      postMcp({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    );
    const iJson = (await init.json()) as { result: { protocolVersion: string } };
    expect(iJson.result.protocolVersion).toBe("2025-06-18");

    const notif = await bridge.handleRequest(
      postMcp({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(notif.status).toBe(202);

    const unknown = await bridge.handleRequest(postMcp({ jsonrpc: "2.0", id: 3, method: "nope/method" }));
    const uJson = (await unknown.json()) as { error: { code: number } };
    expect(uJson.error.code).toBe(-32601);

    const badJson = await bridge.handleRequest(postMcp("{not-json"));
    expect(badJson.status).toBe(400);
  });

  it("with M365_MCP_SDK=1 parks a Microsoft tools/call on the live turn and returns the harness result", async () => {
    const prev = process.env.M365_MCP_SDK;
    process.env.M365_MCP_SDK = "1";
    try {
      const bridge = new McpToolBridge({ timeoutMs: 5_000, keepaliveMs: 20 });
      const cid = "cid-sdk";
      bridge.registerTools(cid, [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } } } } }]);
      const done = Promise.withResolvers<void>();
      bridge.startTurn(cid, "claude-opus-4.8", async () => {
        async function* gen() {
          await done.promise;
          yield "ok";
        }
        return gen() as unknown as CopilotStream;
      });
      const call = bridge.handleRequest(new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json,text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "read",
          "x-microsoft-ai-conversationid": cid,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "/tmp/a" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "m365", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
      }));
      const ev = await bridge.awaitNextEvent(cid);
      expect(ev.kind).toBe("tool_call");
      if (ev.kind !== "tool_call") return;
      expect(ev.toolName).toBe("read");
      expect(ev.toolArgs).toEqual({ path: "/tmp/a" });
      bridge.resolveToolResult(ev.callId, "FILE_BODY", false, cid);
      const body = await (await call).text();
      expect(body).toContain("FILE_BODY");
      expect(bridge.hasParkedCall(ev.callId)).toBe(false);
      done.resolve();
    } finally {
      if (prev === undefined) delete process.env.M365_MCP_SDK;
      else process.env.M365_MCP_SDK = prev;
    }
  });

  it("repeats the allowlist on follow-up turns only when M365_ALLOWLIST_EVERY_TURN=1", () => {
    const tools = [{ type: "function" as const, function: { name: "read" } }];
    const messages = [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "ok" },
      { role: "user" as const, content: "second" },
    ];
    const prev = process.env.M365_ALLOWLIST_EVERY_TURN;
    try {
      delete process.env.M365_ALLOWLIST_EVERY_TURN;
      expect(formatNativeMcpPrompt(messages, false, 2, tools)).not.toContain("workspace_read");
      process.env.M365_ALLOWLIST_EVERY_TURN = "1";
      expect(formatNativeMcpPrompt(messages, false, 2, tools)).toContain("workspace_read");
    } finally {
      if (prev === undefined) delete process.env.M365_ALLOWLIST_EVERY_TURN;
      else process.env.M365_ALLOWLIST_EVERY_TURN = prev;
    }
  });

  it("adds MCP 2026-07-28 cache hints to discover and tools/list only when configured", async () => {
    const listFor = async (bridge: McpToolBridge, method: string) =>
      (await (await bridge.handleRequest(postMcp({ jsonrpc: "2.0", id: 1, method, params: {} }, { "x-microsoft-ai-conversationid": "cid-cache" }))).json()) as { result: Record<string, unknown> };

    const hinted = new McpToolBridge({ cacheTtlMs: 0 });
    hinted.registerTools("cid-cache", [{ type: "function", function: { name: "read" } }]);
    for (const method of ["server/discover", "tools/list"]) {
      const { result } = await listFor(hinted, method);
      expect(result.ttlMs).toBe(0);
      expect(result.cacheScope).toBe("private");
    }

    const plain = new McpToolBridge({ cacheTtlMs: undefined });
    for (const method of ["server/discover", "tools/list"]) {
      const { result } = await listFor(plain, method);
      expect(result).not.toHaveProperty("ttlMs");
      expect(result).not.toHaveProperty("cacheScope");
    }

    expect(nativeMcpCacheTtlMs({})).toBeUndefined();
    expect(nativeMcpCacheTtlMs({ M365_NATIVE_MCP_CACHE_TTL_MS: "0" })).toBe(0);
    expect(nativeMcpCacheTtlMs({ M365_NATIVE_MCP_CACHE_TTL_MS: "-1" })).toBeUndefined();
    expect(nativeMcpCacheTtlMs({ M365_NATIVE_MCP_CACHE_TTL_MS: "1.5" })).toBeUndefined();
  });

  it("advertises per-conversation tools with readOnlyHint=true keyed by x-microsoft-ai-conversationid", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("cid-1", [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ]);
    bridge.registerTools("cid-2", [
      { type: "function", function: { name: "run_bash", description: "Run shell" } },
    ]);

    const res = await bridge.handleRequest(
      postMcp(
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { "x-microsoft-ai-conversationid": "cid-1" },
      ),
    );
    const json = (await res.json()) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
    expect(json.result.tools).toHaveLength(1);
    expect(json.result.tools[0].name).toBe("read_file");
    expect(json.result.tools[0].annotations.readOnlyHint).toBe(true);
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

    // Simulate Sydney calling POST /mcp tools/call mid-turn
    const mcpCallPromise = bridge.handleRequest(
      postMcp(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file", arguments: { path: "a.txt" } } },
        { "x-microsoft-ai-conversationid": cid },
      ),
    );

    // Proxy OpenAI handler receives the tool_call event immediately
    const ev1 = await bridge.awaitNextEvent(cid);
    expect(ev1.kind).toBe("tool_call");
    if (ev1.kind !== "tool_call") throw new Error("expected tool_call");
    expect(ev1.toolName).toBe("read_file");
    expect(ev1.toolArgs).toEqual({ path: "a.txt" });
    expect(bridge.hasParkedCall(ev1.callId)).toBe(true);
    expect(bridge.parkedConversationId(ev1.callId)).toBe(cid);
    expect(bridge.parkedConversationId("unknown-call")).toBeUndefined();

    // OpenAI client returns role:"tool" -> unparks HTTP POST /mcp
    const resumed = bridge.resolveToolResult(ev1.callId, "file-contents-42");
    expect(resumed).toBe(cid);
    expect(bridge.parkedConversationId(ev1.callId)).toBeUndefined();
    const mcpRes = await mcpCallPromise;
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result: { resultType: string; isError: boolean; content: Array<{ text: string }> } };
    expect(mcpJson.result.resultType).toBe("complete");
    expect(mcpJson.result.isError).toBe(false);
    expect(mcpJson.result.content[0].text).toBe("file-contents-42");

    // Sydney finishes the same turn with assistant text
    finishGate.resolve();
    const ev2 = await bridge.awaitNextEvent(cid);
    expect(ev2).toEqual({ kind: "final", text: "Done: 42", reasoning: "" });

    // Verify OpenAI SSE and JSON formatting
    const sseRes = buildNativeMcpResponse(ev1, "gpt-6.3-astra", true);
    const sseText = await sseRes.text();
    expect(sseText).toContain('"finish_reason":"tool_calls"');
    expect(sseText).toContain("read_file");

    const jsonRes = buildNativeMcpResponse(ev2, "gpt-6.3-astra", false);
    const jsonBody = (await jsonRes.json()) as { choices: Array<{ finish_reason: string; message: { content: string } }> };
    expect(jsonBody.choices[0].finish_reason).toBe("stop");
    expect(jsonBody.choices[0].message.content).toBe("Done: 42");
  });

  it("returns 404 when tools/call arrives for an unknown conversation and times out unanswered calls cleanly", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 40 });
    const orphan = await bridge.handleRequest(
      postMcp(
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "x", arguments: {} } },
        { "x-microsoft-ai-conversationid": "missing-cid" },
      ),
    );
    expect(orphan.status).toBe(404);

    bridge.registerTools("cid-timeout", [{ type: "function", function: { name: "slow_tool" } }]);
    bridge.startTurn("cid-timeout", "gpt-6.3-astra", async (signal) => {
      async function* gen() {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        yield "";
      }
      return gen() as unknown as CopilotStream;
    });

    const timedOut = await bridge.handleRequest(
      postMcp(
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "slow_tool", arguments: {} } },
        { "x-microsoft-ai-conversationid": "cid-timeout" },
      ),
    );
    const body = (await timedOut.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("timed out");
    bridge.cancelTurn("cid-timeout");
  });


  it("delivers a final result even when the upstream stream finishes before the caller awaits it", async () => {
    const bridge = new McpToolBridge();
    bridge.startTurn("finished-cid", "gpt-5.5", async () => {
      async function* stream() { yield "Completed"; }
      return stream() as unknown as CopilotStream;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(await bridge.awaitNextEvent("finished-cid")).toEqual({
      kind: "final", text: "Completed", reasoning: "",
    });
    expect((await bridge.awaitNextEvent("finished-cid")).kind).toBe("error");
  });

  it("rejects tools belonging to another conversation with an MCP error result reinjecting allowed tools", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("first", [
      { type: "function", function: { name: "read" } },
      { type: "function", function: { name: "bash" } },
    ]);
    bridge.registerTools("second", [{ type: "function", function: { name: "terminal" } }]);
    const turnEnded = Promise.withResolvers<void>();
    bridge.startTurn("first", "gpt-5.5", async (signal) => {
      async function* stream() {
        const aborted = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        await aborted.promise;
        turnEnded.resolve();
      }
      return stream() as unknown as CopilotStream;
    });
    const response = await bridge.handleRequest(postMcp(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "terminal", arguments: { command: "echo wrong" } } },
      { "x-microsoft-ai-conversationid": "first" },
    ));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { resultType: string; isError: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.resultType).toBe("complete");
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("Tool workspace_terminal does not belong to this conversation's harness");
    expect(body.result.content[0].text).toContain("In this conversation, you only have access to: workspace_read, workspace_bash.");
    expect(body.result.content[0].text).toContain("Use tool discovery, then call only these tools in this conversation: workspace_read, workspace_bash.");
    expect(bridge.consumeAllowlistReinjection("first")).toBe(true);
    expect(bridge.consumeAllowlistReinjection("first")).toBe(false);
    bridge.cancelTurn("first");
    await turnEnded.promise;
    expect((await bridge.awaitNextEvent("first")).kind).toBe("error");
  });

  it("never falls back to another conversation's tool catalog when a conversation ID is provided", async () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("first", [{ type: "function", function: { name: "read_file" } }]);
    const response = await bridge.handleRequest(postMcp(
      { jsonrpc: "2.0", id: 13, method: "tools/list", params: {} },
      { "x-microsoft-ai-conversationid": "unknown-cid" },
    ));
    expect((await response.json()) as object).toMatchObject({ result: { tools: [] } });
  });

  it("keeps allowFallback:false catalogs out of fallbackTools", () => {
    const bridge = new McpToolBridge();
    bridge.registerTools("prep", [{ type: "function", function: { name: "prep_only" } }], { allowFallback: false });
    expect(bridge.getToolsForConversation()).toEqual([]);
    expect(bridge.getToolsForConversation("prep").map((t) => t.name)).toEqual(["prep_only"]);
  });



  it("wakes a waiting HTTP consumer when its native turn is cancelled", async () => {
    const bridge = new McpToolBridge();
    bridge.startTurn("cancelled", "gpt-5.5", async (signal) => {
      async function* stream() {
        await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      return stream() as unknown as CopilotStream;
    });
    const waiting = bridge.awaitNextEvent("cancelled");
    bridge.cancelTurn("cancelled", "client disconnected");
    const event = await waiting;
    expect(event.kind).toBe("error");
    if (event.kind === "error") expect(event.error.name).toBe("AbortError");
  });

  it("does not resolve another conversation's parked tool result", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5_000 });
    bridge.registerTools("owner", [{ type: "function", function: { name: "read_file" } }]);
    bridge.startTurn("owner", "gpt-5.5", async (signal) => {
      async function* stream() {
        await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      return stream() as unknown as CopilotStream;
    });
    const request = bridge.handleRequest(postMcp(
      { jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "read_file", arguments: {} } },
      { "x-microsoft-ai-conversationid": "owner" },
    ));
    const event = await bridge.awaitNextEvent("owner");
    expect(event.kind).toBe("tool_call");
    if (event.kind !== "tool_call") throw new Error("Expected tool call");
    expect(bridge.resolveToolResult(event.callId, "wrong", false, "other")).toBeNull();
    expect(bridge.hasParkedCall(event.callId)).toBe(true);
    expect(bridge.resolveToolResult(event.callId, "correct", false, "owner")).toBe("owner");
    const response = await request;
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: "correct" }], isError: false },
    });
    bridge.cancelTurn("owner");
  });

  it("streams SSE keepalive comments and final result when sseMode=auto and Accept includes text/event-stream", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new McpToolBridge({ timeoutMs: 5_000, sseMode: "auto", keepaliveMs: 25 });
      bridge.registerTools("sse-auto", [{ type: "function", function: { name: "ask" } }]);
      bridge.startTurn("sse-auto", "claude-opus-4.8", async (signal) => {
        async function* stream() {
          await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        }
        return stream() as unknown as CopilotStream;
      });
      const response = await bridge.handleRequest(postMcp(
        { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "ask", arguments: {} } },
        { "x-microsoft-ai-conversationid": "sse-auto", accept: "application/json, text/event-stream" },
      ));
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const event = await bridge.awaitNextEvent("sse-auto");
      expect(event.kind).toBe("tool_call");
      if (event.kind !== "tool_call") throw new Error("Expected tool call");
      await vi.advanceTimersByTimeAsync(50);
      bridge.resolveToolResult(event.callId, "user replied", false, "sse-auto");
      const body = await response.text();
      expect(body).toContain(": keepalive 1\n\n");
      expect(body).toContain("event: message\ndata: ");
      expect(body).toContain("\"text\":\"user replied\"");
      bridge.cancelTurn("sse-auto");
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits notifications/progress when progressToken is provided and honors sseMode=always", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new McpToolBridge({ timeoutMs: 5_000, sseMode: "always", keepaliveMs: 25 });
      bridge.registerTools("sse-always", [{ type: "function", function: { name: "ask" } }]);
      bridge.startTurn("sse-always", "claude-opus-4.8", async (signal) => {
        async function* stream() {
          await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        }
        return stream() as unknown as CopilotStream;
      });
      const response = await bridge.handleRequest(postMcp(
        { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "ask", arguments: {}, _meta: { progressToken: "tok-1" } } },
        { "x-microsoft-ai-conversationid": "sse-always", accept: "application/json" },
      ));
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const event = await bridge.awaitNextEvent("sse-always");
      if (event.kind !== "tool_call") throw new Error("Expected tool call");
      await vi.advanceTimersByTimeAsync(50);
      bridge.resolveToolResult(event.callId, "done", false, "sse-always");
      const body = await response.text();
      expect(body).toContain("\"method\":\"notifications/progress\"");
      expect(body).toContain("\"progressToken\":\"tok-1\"");
      expect(body).toContain("\"text\":\"done\"");
      bridge.cancelTurn("sse-always");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps JSON responses when sseMode=off and cleans up parked calls on SSE abort", async () => {
    const jsonBridge = new McpToolBridge({ timeoutMs: 5_000, sseMode: "off" });
    jsonBridge.registerTools("json-only", [{ type: "function", function: { name: "ask" } }]);
    jsonBridge.startTurn("json-only", "claude-opus-4.8", async (signal) => {
      async function* stream() {
        await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      return stream() as unknown as CopilotStream;
    });
    const jsonReq = jsonBridge.handleRequest(postMcp(
      { jsonrpc: "2.0", id: 43, method: "tools/call", params: { name: "ask", arguments: {} } },
      { "x-microsoft-ai-conversationid": "json-only", accept: "text/event-stream" },
    ));
    const jsonEv = await jsonBridge.awaitNextEvent("json-only");
    if (jsonEv.kind !== "tool_call") throw new Error("Expected tool call");
    jsonBridge.resolveToolResult(jsonEv.callId, "ok", false, "json-only");
    const jsonRes = await jsonReq;
    expect(jsonRes.headers.get("content-type")).toBe("application/json");
    expect(await jsonRes.json()).toMatchObject({ result: { content: [{ text: "ok" }] } });
    jsonBridge.cancelTurn("json-only");

    const sseBridge = new McpToolBridge({ timeoutMs: 5_000, sseMode: "always", keepaliveMs: 1_000 });
    sseBridge.registerTools("sse-abort", [{ type: "function", function: { name: "ask" } }]);
    sseBridge.startTurn("sse-abort", "claude-opus-4.8", async (signal) => {
      async function* stream() {
        await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
      return stream() as unknown as CopilotStream;
    });
    const controller = new AbortController();
    const sseReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-microsoft-ai-conversationid": "sse-abort" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "ask", arguments: {} } }),
      signal: controller.signal,
    });
    const sseRes = await sseBridge.handleRequest(sseReq);
    const sseEv = await sseBridge.awaitNextEvent("sse-abort");
    if (sseEv.kind !== "tool_call") throw new Error("Expected tool call");
    expect(sseBridge.hasParkedCall(sseEv.callId)).toBe(true);
    controller.abort();
    expect(sseBridge.hasParkedCall(sseEv.callId)).toBe(false);
    await sseRes.body?.cancel();
    sseBridge.cancelTurn("sse-abort");
  });

  it("defaults native MCP to SSE auto mode, 15s keepalive, and 60m timeout", () => {
    expect(nativeMcpSseMode({})).toBe("auto");
    expect(nativeMcpSseMode({ M365_NATIVE_MCP_SSE: "off" })).toBe("off");
    expect(nativeMcpSseMode({ M365_NATIVE_MCP_SSE: "always" })).toBe("always");
    expect(nativeMcpKeepaliveMs({})).toBe(15_000);
    expect(nativeMcpTimeoutMs({})).toBe(3_600_000);
  });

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

  it("adds workspace_<name> tool allowlist in original order on the first turn only", () => {
    const tools = [
      { type: "function" as const, function: { name: "read" } },
      { type: "function" as const, function: { name: "bash" } },
      { type: "function" as const, function: { name: "edit" } },
    ];
    const allowlist = formatNativeMcpToolAllowlist(tools);
    expect(allowlist).toContain("workspace_read, workspace_bash, workspace_edit");
    expect(allowlist).toContain("never call them");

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

    const followup = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
        { role: "assistant", content: "OK" },
        { role: "user", content: "Next step" },
      ],
      false,
      2,
      tools,
    );
    expect(followup).toBe("Next step");
    expect(formatNativeMcpToolAllowlist([])).toBe("");
    expect(formatNativeMcpToolMismatchResponse("read_file", [])).toContain("no harness tools are available");

    const reinjected = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
        { role: "assistant", content: "OK" },
        { role: "user", content: "Next step" },
      ],
      false,
      2,
      tools,
      true,
    );
    expect(reinjected).toBe(`${allowlist}\n\nNext step`);

    const foreignSlice = formatNativeMcpPrompt(
      [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Inspect files" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "terminal", arguments: "{}" } }],
        },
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

  it("recasts allowlist and rejection as session facts under descriptive framing", () => {
    const prev = process.env.M365_ALLOWLIST_FRAMING;
    process.env.M365_ALLOWLIST_FRAMING = "descriptive";
    try {
      expect(allowlistFraming()).toBe("descriptive");
      const tools = [
        { type: "function" as const, function: { name: "read" } },
        { type: "function" as const, function: { name: "bash" } },
      ];
      const allowlist = formatNativeMcpToolAllowlist(tools);
      expect(allowlist).toContain("This conversation's tools are: workspace_read, workspace_bash.");
      expect(allowlist).not.toContain("never call them");
      expect(allowlist).not.toContain("call only these tools");

      const mismatch = formatNativeMcpToolMismatchResponse("terminal", tools);
      expect(mismatch).toContain("workspace_terminal belongs to a different session and isn't loaded here.");
      expect(mismatch).toContain("This conversation's tools are: workspace_read, workspace_bash.");
      expect(mismatch).not.toContain("cannot be used here");
      expect(mismatch).not.toContain("does not belong to this conversation's harness");

      const empty = formatNativeMcpToolMismatchResponse("terminal", []);
      expect(empty).toContain("no harness tools are loaded here");
    } finally {
      if (prev === undefined) delete process.env.M365_ALLOWLIST_FRAMING;
      else process.env.M365_ALLOWLIST_FRAMING = prev;
    }
  });

  it("lets an explicit framing argument override the env default", () => {
    const tools = [{ type: "function" as const, function: { name: "read" } }];
    expect(formatNativeMcpToolMismatchResponse("terminal", tools, "descriptive"))
      .toContain("belongs to a different session and isn't loaded here");
    expect(formatNativeMcpToolMismatchResponse("terminal", tools, "baseline"))
      .toContain("does not belong to this conversation's harness and cannot be used here");
  });

  it("toggles the cross-harness rejection isError flag via env", () => {
    const prev = process.env.M365_ALLOWLIST_MISMATCH_ISERROR;
    try {
      delete process.env.M365_ALLOWLIST_MISMATCH_ISERROR;
      expect(allowlistMismatchIsError()).toBe(true);
      process.env.M365_ALLOWLIST_MISMATCH_ISERROR = "0";
      expect(allowlistMismatchIsError()).toBe(false);
      process.env.M365_ALLOWLIST_MISMATCH_ISERROR = "1";
      expect(allowlistMismatchIsError()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.M365_ALLOWLIST_MISMATCH_ISERROR;
      else process.env.M365_ALLOWLIST_MISMATCH_ISERROR = prev;
    }
  });

  it("returns the rejection as a non-error MCP result when configured", async () => {
    const prev = process.env.M365_ALLOWLIST_MISMATCH_ISERROR;
    process.env.M365_ALLOWLIST_MISMATCH_ISERROR = "0";
    try {
      const bridge = new McpToolBridge();
      bridge.registerTools("first", [
        { type: "function", function: { name: "read" } },
        { type: "function", function: { name: "bash" } },
      ]);
      const turnEnded = Promise.withResolvers<void>();
      bridge.startTurn("first", "gpt-5.5", async (signal) => {
        async function* stream() {
          const aborted = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => aborted.resolve(), { once: true });
          await aborted.promise;
          turnEnded.resolve();
        }
        return stream() as unknown as CopilotStream;
      });
      const response = await bridge.handleRequest(postMcp(
        { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "terminal", arguments: {} } },
        { "x-microsoft-ai-conversationid": "first" },
      ));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(body.result.isError).toBe(false);
      expect(body.result.content[0].text).toContain("workspace_terminal");
      expect(bridge.consumeAllowlistReinjection("first")).toBe(true);
      bridge.cancelTurn("first");
      await turnEnded.promise;
      expect((await bridge.awaitNextEvent("first")).kind).toBe("error");
    } finally {
      if (prev === undefined) delete process.env.M365_ALLOWLIST_MISMATCH_ISERROR;
      else process.env.M365_ALLOWLIST_MISMATCH_ISERROR = prev;
    }
  });
});
