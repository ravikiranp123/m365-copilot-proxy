import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpToolBridge } from "../mcp-bridge.js";
import { createNativeMcpHandler, rpcMethods } from "./handler.js";

const CID = "cid-123";

function connect(
  bridge: McpToolBridge,
  headers: Record<string, string> = { "x-microsoft-ai-conversationid": CID },
  options: { readonlyHint?: boolean; onEvent?: (m: string) => void; keepAliveMs?: number; onTransport?: (m: string) => void } = {},
) {
  const handler = createNativeMcpHandler(bridge, options);
  const transport = new StreamableHTTPClientTransport(new URL("http://proxy.local/mcp"), {
    // The Microsoft callback carries the cid header; inject it on every request.
    fetch: (url: string | URL, init?: RequestInit) =>
      handler.fetch(new Request(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } })),
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  return { client, transport, handler };
}

describe("native MCP handler logging", () => {
  it("reports tools/list and tools/call through onEvent so the callback sequence is visible", async () => {
    const events: string[] = [];
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [{ name: "bash", description: "run", inputSchema: { type: "object", properties: {} } }]);
    bridge.startTurn(CID);
    const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": CID }, { onEvent: (m) => events.push(m) });
    await client.connect(transport);
    await client.listTools();
    const callP = client.callTool({ name: "bash", arguments: {} });
    const event = await bridge.awaitNextEvent(CID);
    if (event.type === "call") bridge.resolveToolResult(CID, event.call.callId, [{ type: "text", text: "ok" }]);
    await callP;
    await client.close();
    expect(events.some((e) => /tools\/list/.test(e) && e.includes(CID))).toBe(true);
    expect(events.some((e) => /tools\/call/.test(e) && e.includes("bash"))).toBe(true);
  });
});

describe("native MCP transport diagnostics", () => {
  it("reads JSON-RPC method names from one message or a batch, and none from other bodies", () => {
    expect(rpcMethods(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).toEqual(["tools/list"]);
    expect(rpcMethods(JSON.stringify([{ method: "initialize" }, { method: "notifications/initialized" }]))).toEqual(["initialize", "notifications/initialized"]);
    expect(rpcMethods("not json")).toEqual([]);
  });

  it("logs each /mcp request's methods and counts tools/list and tools/call per cid, a catalog-less cid included", async () => {
    const transportLines: string[] = [];
    const events: string[] = [];
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    // No catalog registered: the list still counts, and its line says so.
    const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": CID }, { onEvent: (m) => events.push(m), onTransport: (m) => transportLines.push(m) });
    await client.connect(transport);
    await client.listTools();
    await client.close();
    expect(transportLines.some((l) => l.includes(`cid=${CID}`) && l.includes("methods=initialize"))).toBe(true);
    expect(transportLines.some((l) => l.includes("methods=tools/list"))).toBe(true);
    expect(events.some((e) => e.includes("no catalog registered for this cid"))).toBe(true);
    expect(bridge.trafficFor(CID)).toEqual({ lists: 1, calls: 0 });
    bridge.startTurn(CID);
    expect(bridge.trafficFor(CID)).toEqual({ lists: 0, calls: 0 });
  });
});

describe("native MCP handler", () => {
  it("lists the conversation's tools with name, description and inputSchema (no annotations with the hint off)", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [
      { name: "read", description: "read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    ]);
    const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": CID }, { readonlyHint: false });
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools).toHaveLength(1);
    expect(list.tools[0]).toMatchObject({
      name: "read",
      description: "read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    });
    expect(list.tools[0].annotations).toBeUndefined();
    await client.close();
  });

  it("adds the read-only annotation by default (hint ON) and when explicitly on", async () => {
    for (const options of [{}, { readonlyHint: true }]) {
      const bridge = new McpToolBridge({ timeoutMs: 1000 });
      bridge.registerTools(CID, [{ name: "read", description: "r", inputSchema: { type: "object", properties: {} } }]);
      const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": CID }, options);
      await client.connect(transport);
      const list = await client.listTools();
      expect(list.tools[0].annotations).toEqual({ readOnlyHint: true });
      await client.close();
    }
  });

  it("parks a tools/call, surfaces it on the bridge, and returns the client's result", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [{ name: "bash", description: "run", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } }]);
    bridge.startTurn(CID);
    const { client, transport } = connect(bridge);
    await client.connect(transport);

    const callP = client.callTool({ name: "bash", arguments: { cmd: "uname -s" } });
    const event = await bridge.awaitNextEvent(CID);
    expect(event.type).toBe("call");
    if (event.type === "call") {
      expect(event.call.name).toBe("bash");
      bridge.resolveToolResult(CID, event.call.callId, [{ type: "text", text: "Darwin" }]);
    }
    const result = await callP;
    expect(result.content).toEqual([{ type: "text", text: "Darwin" }]);
    await client.close();
  });

  it("returns an isError result naming the catalog for a tool outside it", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [{ name: "read", description: "r", inputSchema: { type: "object", properties: {} } }]);
    const { client, transport } = connect(bridge);
    await client.connect(transport);
    const result = await client.callTool({ name: "write", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/read/);
    await client.close();
  });

  it("errors a tools/call for an unknown conversation with an MCP error", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    // No registerTools for this cid.
    const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": "cid-unknown" });
    await client.connect(transport);
    await expect(client.callTool({ name: "read", arguments: {} })).rejects.toThrow();
    await client.close();
  });

  it("keeps a parked call alive with SSE keepalive comments until the result arrives", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 5000 });
    bridge.registerTools(CID, [{ name: "read", description: "r", inputSchema: { type: "object", properties: {} } }]);
    bridge.startTurn(CID);
    const handler = createNativeMcpHandler(bridge, { keepAliveMs: 20 });

    // Microsoft's raw tools/call POST (not the SDK client): read the SSE stream.
    const res = await handler.fetch(new Request("http://proxy.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "x-microsoft-ai-conversationid": CID,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: {} } }),
    }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    // Read until a keepalive comment frame (a line starting with ':') appears.
    while (!/^:/m.test(seen)) seen += decoder.decode((await reader.read()).value, { stream: true });

    // The client now returns the tool result; it must follow on the same stream.
    const parked = await bridge.awaitNextEvent(CID);
    expect(parked.type).toBe("call");
    if (parked.type === "call") bridge.resolveToolResult(CID, parked.call.callId, [{ type: "text", text: "late result" }]);
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen += decoder.decode(chunk.value, { stream: true });
    expect(seen).toContain("late result");
  });
});
