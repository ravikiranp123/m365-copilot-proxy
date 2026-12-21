import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpToolBridge, nativeMcpKeepaliveMs, nativeMcpTimeoutMs, type NativeTool } from "./mcp-bridge.js";

const tool = (name: string): NativeTool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { x: { type: "string" } } },
});

describe("nativeMcpTimeoutMs", () => {
  it("defaults to 60 minutes", () => {
    expect(nativeMcpTimeoutMs({})).toBe(3_600_000);
  });
  it("raises a lower value to 60 minutes with a warning", () => {
    const warn = vi.fn();
    expect(nativeMcpTimeoutMs({ M365_NATIVE_MCP_TIMEOUT_MS: "1000" }, warn)).toBe(3_600_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it("keeps a value at or above 60 minutes", () => {
    expect(nativeMcpTimeoutMs({ M365_NATIVE_MCP_TIMEOUT_MS: "7200000" })).toBe(7_200_000);
  });
  it("falls back to the default on an unreadable value", () => {
    expect(nativeMcpTimeoutMs({ M365_NATIVE_MCP_TIMEOUT_MS: "nope" })).toBe(3_600_000);
  });
});

describe("nativeMcpKeepaliveMs", () => {
  it("defaults to 15 seconds", () => {
    expect(nativeMcpKeepaliveMs({})).toBe(15_000);
  });
  it("reads a positive override", () => {
    expect(nativeMcpKeepaliveMs({ M365_NATIVE_MCP_KEEPALIVE_MS: "5000" })).toBe(5_000);
  });
  it("allows 0 to disable the keepalive", () => {
    expect(nativeMcpKeepaliveMs({ M365_NATIVE_MCP_KEEPALIVE_MS: "0" })).toBe(0);
  });
  it("falls back to the default on an unreadable or negative value", () => {
    expect(nativeMcpKeepaliveMs({ M365_NATIVE_MCP_KEEPALIVE_MS: "nope" })).toBe(15_000);
    expect(nativeMcpKeepaliveMs({ M365_NATIVE_MCP_KEEPALIVE_MS: "-1" })).toBe(15_000);
  });
});

describe("McpToolBridge", () => {
  let bridge: McpToolBridge;
  beforeEach(() => {
    bridge = new McpToolBridge({ timeoutMs: 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists a conversation's registered tools and knows unknown ones", () => {
    bridge.registerTools("cid-1", [tool("read"), tool("bash")]);
    expect(bridge.toolsFor("cid-1")?.map((t) => t.name)).toEqual(["read", "bash"]);
    expect(bridge.toolsFor("cid-unknown")).toBeUndefined();
  });

  it("forget drops an idle conversation but keeps one with a parked call", () => {
    bridge.registerTools("cid-1", [tool("read")]);
    expect(bridge.hasConversation("cid-1")).toBe(true);
    bridge.forget("cid-1");
    expect(bridge.hasConversation("cid-1")).toBe(false);
    // A cid with a parked call is kept.
    bridge.registerTools("cid-2", [tool("read")]);
    bridge.startTurn("cid-2");
    bridge.parkCall("cid-2", { callId: "c1", name: "read", arguments: {} });
    bridge.forget("cid-2");
    expect(bridge.hasConversation("cid-2")).toBe(true);
    // forget on an unknown cid is a no-op.
    expect(() => bridge.forget("cid-none")).not.toThrow();
  });

  it("parks a call, surfaces it as an event, and resolves it on the tool result", async () => {
    bridge.registerTools("cid-1", [tool("read")]);
    bridge.startTurn("cid-1");
    const result = bridge.parkCall("cid-1", { callId: "c1", name: "read", arguments: { x: "y" } });
    const event = await bridge.awaitNextEvent("cid-1");
    expect(event).toEqual({ type: "call", call: { callId: "c1", name: "read", arguments: { x: "y" } } });
    bridge.resolveToolResult("cid-1", "c1", [{ type: "text", text: "contents" }]);
    expect(await result).toEqual({ content: [{ type: "text", text: "contents" }] });
  });

  it("keeps two conversations independent", async () => {
    bridge.registerTools("a", [tool("read")]);
    bridge.registerTools("b", [tool("bash")]);
    bridge.startTurn("a");
    bridge.startTurn("b");
    const ra = bridge.parkCall("a", { callId: "a1", name: "read", arguments: {} });
    const rb = bridge.parkCall("b", { callId: "b1", name: "bash", arguments: {} });
    bridge.resolveToolResult("b", "b1", [{ type: "text", text: "B" }]);
    expect(await rb).toEqual({ content: [{ type: "text", text: "B" }] });
    bridge.resolveToolResult("a", "a1", [{ type: "text", text: "A" }]);
    expect(await ra).toEqual({ content: [{ type: "text", text: "A" }] });
  });

  it("resolves a parked call with an error result on timeout", async () => {
    vi.useFakeTimers();
    bridge.registerTools("cid-1", [tool("read")]);
    bridge.startTurn("cid-1");
    const result = bridge.parkCall("cid-1", { callId: "c1", name: "read", arguments: {} });
    await vi.advanceTimersByTimeAsync(1001);
    const r = await result;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/timed out/i);
  });

  it("cancelTurn rejects every parked call with an error result and emits a cancel event", async () => {
    bridge.registerTools("cid-1", [tool("read")]);
    bridge.startTurn("cid-1");
    const result = bridge.parkCall("cid-1", { callId: "c1", name: "read", arguments: {} });
    await bridge.awaitNextEvent("cid-1");
    bridge.cancelTurn("cid-1", "client disconnected");
    const r = await result;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/client disconnected/);
    expect(await bridge.awaitNextEvent("cid-1")).toEqual({ type: "cancel", reason: "client disconnected" });
  });

  it("startTurn clears a previous turn's pending calls and events", async () => {
    bridge.registerTools("cid-1", [tool("read")]);
    bridge.startTurn("cid-1");
    const stale = bridge.parkCall("cid-1", { callId: "old", name: "read", arguments: {} });
    bridge.startTurn("cid-1");
    const r = await stale;
    expect(r.isError).toBe(true);
  });
});
