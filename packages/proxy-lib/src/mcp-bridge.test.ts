import { describe, expect, it } from "vitest";
import type { CopilotStream } from "@m365-copilot/core";
import { McpToolBridge, buildNativeMcpResponse, formatNativeMcpPrompt } from "./mcp-bridge.js";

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

    // OpenAI client returns role:"tool" -> unparks HTTP POST /mcp
    const resumed = bridge.resolveToolResult(ev1.callId, "file-contents-42");
    expect(resumed).toBe(cid);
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
});
