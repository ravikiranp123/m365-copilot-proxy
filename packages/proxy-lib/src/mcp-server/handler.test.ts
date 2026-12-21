import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpToolBridge } from "../mcp-bridge.js";
import { createNativeMcpHandler } from "./handler.js";

const CID = "cid-123";

function connect(
  bridge: McpToolBridge,
  headers: Record<string, string> = { "x-microsoft-ai-conversationid": CID },
  options: { readonlyHint?: boolean } = {},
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

describe("native MCP handler", () => {
  it("lists the conversation's tools with name, description and inputSchema", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [
      { name: "read", description: "read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    ]);
    const { client, transport } = connect(bridge);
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

  it("adds the read-only annotation when the hint is on", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    bridge.registerTools(CID, [{ name: "read", description: "r", inputSchema: { type: "object", properties: {} } }]);
    const { client, transport } = connect(bridge, { "x-microsoft-ai-conversationid": CID }, { readonlyHint: true });
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools[0].annotations).toEqual({ readOnlyHint: true });
    await client.close();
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
});
