import { afterEach, describe, expect, it } from "vitest";
import { wire } from "./settlement-wire.fixture.js";
import { handleChatCompletion, isEphemeralSideChannel, SessionPool } from "./handler.js";
import { McpToolBridge } from "./mcp-bridge.js";
import { ChatCompletionRequest } from "./schemas.js";

// Replace only the physical transport via the native Vitest configuration.

const token = `x.${Buffer.from(JSON.stringify({ oid: "synthetic", tid: "synthetic", aud: "test", iss: "test", exp: 9999999999 })).toString("base64url")}.x`;
const expected = "x = [regex]::Replace(a)\nthen the rest";
const oldTransport = process.env.M365_TRANSPORT;
const oldIdle = process.env.M365_TURN_IDLE_MS;
const oldNativeAgent = process.env.M365_NATIVE_MCP_AGENT_ID;
afterEach(() => {
  if (oldTransport === undefined) delete process.env.M365_TRANSPORT; else process.env.M365_TRANSPORT = oldTransport;
  if (oldIdle === undefined) delete process.env.M365_TURN_IDLE_MS; else process.env.M365_TURN_IDLE_MS = oldIdle;
  if (oldNativeAgent === undefined) delete process.env.M365_NATIVE_MCP_AGENT_ID; else process.env.M365_NATIVE_MCP_AGENT_ID = oldNativeAgent;
});

describe("proxy response settlement across real sessions", () => {
  for (const [transport, ending] of [["chathub", "3"], ["chathub", "7"], ["streamhub", "request_end"], ["streamhub", "grace"], ["chathub", "close"], ["streamhub", "close"]] as const) {
    for (const stream of [false, true]) it(`${transport} ${ending} ${stream ? "SSE" : "JSON"}`, async () => {
      wire.transport = transport; wire.ending = ending; wire.sockets = [];
      process.env.M365_TRANSPORT = transport;
      process.env.M365_TURN_IDLE_MS = "9000";
      const pool = new SessionPool({ getToken: async () => token, useAgent: false });
      const body = ChatCompletionRequest.parse({ model: "m365-copilot", stream, messages: [{ role: "user", content: "hello" }] });
      const response = await handleChatCompletion(body, pool);
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(wire.sockets).toHaveLength(1);
      if (ending !== "close") {
        expect(wire.sockets[0].closed).toBe(true);
        expect(wire.sockets[0].readyState).toBe(2); // close deliberately never acknowledged
      }
      if (stream) {
        const chunks = text.split("\n").filter(x => x.startsWith("data: ") && x !== "data: [DONE]")
          .map(x => JSON.parse(x.slice(6)).choices?.[0]?.delta?.content).filter((x): x is string => typeof x === "string");
        expect(chunks.join("")).toBe(expected);
        expect(text).toContain("data: [DONE]");
      } else {
        expect(JSON.parse(text).choices[0].message.content).toBe(expected);
      }
    }, 12000);
  }
});

describe("ephemeral side-channel isolation and native MCP resets", () => {
  const sampleTools = [{ type: "function" as const, function: { name: "read", description: "read file", parameters: { type: "object", properties: {} } } }];

  it("classifies <composer-prediction>, <btw>, and metadata.omp_request_class=side as side-channel", () => {
    expect(isEphemeralSideChannel(ChatCompletionRequest.parse({
      model: "claude-fable-5.1",
      messages: [
        { role: "user", content: "real task" },
        { role: "assistant", content: "done" },
        { role: "user", content: "Ephemeral side-channel turn; reuses current conversation context.\n<composer-prediction>...</composer-prediction>" },
      ],
    }))).toBe(true);

    expect(isEphemeralSideChannel(ChatCompletionRequest.parse({
      model: "claude-fable-5.1",
      metadata: { omp_request_class: "side" },
      messages: [{ role: "user", content: "quick question" }],
    }))).toBe(true);

    expect(isEphemeralSideChannel(ChatCompletionRequest.parse({
      model: "claude-fable-5.1",
      messages: [
        { role: "user", content: "real task" },
        { role: "assistant", content: "done" },
        { role: "user", content: "now run tests" },
      ],
    }))).toBe(false);
  });

  it("keeps side-channel turns out of the main SessionPool conversation and off sentinelMcpAgent", async () => {
    wire.transport = "chathub";
    wire.ending = "3";
    wire.sockets = [];
    process.env.M365_NATIVE_MCP_AGENT_ID = "T_dev.sentinelMcpDevAgent";
    const pool = new SessionPool({ getToken: async () => token, useAgent: true });
    const mcpBridge = new McpToolBridge();

    const turn1 = ChatCompletionRequest.parse({
      model: "gpt-6.3-astra",
      tools: sampleTools,
      prompt_cache_key: "sess-1",
      messages: [{ role: "user", content: "inspect repo" }],
    });
    const res1 = await handleChatCompletion(turn1, pool, { mcpBridge });
    expect(res1.status).toBe(200);
    const mainConv = pool.resolve(
      [...turn1.messages, { role: "assistant", content: expected }, { role: "user", content: "follow up" }],
      sampleTools,
      "sess-1",
    );
    const mainCid = mainConv.session.conversationId;

    // Ephemeral side-channel with identical first user message, tool catalog, and sessionKey
    const sideReq = ChatCompletionRequest.parse({
      model: "gpt-6.3-astra",
      tools: sampleTools,
      prompt_cache_key: "sess-1",
      messages: [
        { role: "user", content: "inspect repo" },
        { role: "assistant", content: expected },
        { role: "user", content: "Ephemeral side-channel turn; reuses current conversation context.\n<composer-prediction>suggest next</composer-prediction>" },
      ],
    });
    const sideRes = await handleChatCompletion(sideReq, pool, { mcpBridge });
    expect(sideRes.status).toBe(200);

    // Main conversation state and sentMessageCount must remain untouched
    expect(mainConv.sentMessageCount).toBe(1);
    expect(mainConv.session.conversationId).toBe(mainCid);
    const sideSocket = wire.sockets[1];
    expect(new URL(sideSocket.url).searchParams.get("ConversationId")).not.toBe(mainCid);
    expect(new URL(sideSocket.url).searchParams.get("gptId")).toBeNull();
  });

  it("resets upstream conversation on model switch in native MCP mode over Chathub", async () => {
    wire.transport = "chathub";
    wire.ending = "3";
    wire.sockets = [];
    delete process.env.M365_TRANSPORT;
    process.env.M365_NATIVE_MCP_AGENT_ID = "T_dev.sentinelMcpDevAgent";
    const pool = new SessionPool({ getToken: async () => token, useAgent: true });
    const mcpBridge = new McpToolBridge();

    const r1 = await handleChatCompletion(ChatCompletionRequest.parse({
      model: "claude-fable-5.1",
      tools: sampleTools,
      prompt_cache_key: "sess-switch",
      messages: [{ role: "user", content: "turn 1" }],
    }), pool, { mcpBridge });
    expect(r1.status).toBe(200);

    const cid1 = new URL(wire.sockets[0].url).searchParams.get("ConversationId");
    // Same model turn 2 continues same Chathub conversation
    const r2 = await handleChatCompletion(ChatCompletionRequest.parse({
      model: "claude-fable-5.1",
      tools: sampleTools,
      prompt_cache_key: "sess-switch",
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: expected },
        { role: "user", content: "turn 2" },
      ],
    }), pool, { mcpBridge });
    expect(r2.status).toBe(200);
    expect(new URL(wire.sockets[1].url).searchParams.get("ConversationId")).toBe(cid1);

    // Switching model starts a fresh upstream conversation and replays history
    const r3 = await handleChatCompletion(ChatCompletionRequest.parse({
      model: "gpt-6.3-astra",
      tools: sampleTools,
      prompt_cache_key: "sess-switch",
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: expected },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: expected },
        { role: "user", content: "turn 3" },
      ],
    }), pool, { mcpBridge });
    expect(r3.status).toBe(200);
    const cid3 = new URL(wire.sockets[2].url).searchParams.get("ConversationId");
    expect(cid3).not.toBe(cid1);
    const frames3 = wire.sockets[2].sent.flatMap((s) => s.split("\x1e").filter(Boolean)).map((s) => JSON.parse(s));
    const sent3 = frames3.find((f) => f.target === "chat");
    expect(sent3.arguments[0].isStartOfSession).toBe(true);
    expect(sent3.arguments[0].message.text).toContain("turn 1");
  });
});
