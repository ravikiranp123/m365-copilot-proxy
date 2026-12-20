import { describe, expect, it } from "vitest";
import { createHarnessMcpHandler, type HarnessMcpBackend, type HarnessTool, type HarnessToolResult } from "./handler.js";

// Request shapes copied from live Microsoft 365 Copilot callbacks (2026-12-20 logs):
// accept, user agent, _meta keys and which SEP-2243 headers were present.
const ACCEPT = "application/json,text/event-stream";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "Microsoft 365 Copilot", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function msRequest(method: string, params: Record<string, unknown>, opts: { cid?: string; name?: string; versionHeader?: boolean; signal?: AbortSignal } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", accept: ACCEPT, "user-agent": UA, "mcp-method": method };
  if (opts.versionHeader !== false) headers["mcp-protocol-version"] = "2026-07-28";
  if (opts.name) headers["mcp-name"] = opts.name;
  if (opts.cid) headers["x-microsoft-ai-conversationid"] = opts.cid;
  return new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: META } }),
    signal: opts.signal,
  });
}

/** Last JSON-RPC message in a JSON or SSE body. */
async function rpc(response: Response): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  return JSON.parse(data.at(-1)!);
}

const READ: HarnessTool = { name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };

function backend(overrides: Partial<HarnessMcpBackend> = {}): HarnessMcpBackend & { calls: Array<{ cid: string; name: string; args: unknown }> } {
  const calls: Array<{ cid: string; name: string; args: unknown }> = [];
  return {
    calls,
    catalog: (cid) => (cid === "cid-omp" ? [READ] : undefined),
    callTool: async ({ conversationId, name, arguments: args }) => {
      calls.push({ cid: conversationId, name, args });
      const path = args && typeof args === "object" && "path" in args ? String(args.path) : "?";
      return { content: [{ type: "text", text: `read ${path}` }] };
    },
    rejectForeignTool: (name) => ({ content: [{ type: "text", text: `Tool workspace_${name} does not belong to this conversation's harness.` }], isError: true }),
    ...overrides,
  };
}

describe("createHarnessMcpHandler (SDK v2)", () => {
  it("answers Microsoft's server/discover, with and without MCP-Protocol-Version", async () => {
    const handler = createHarnessMcpHandler(backend(), { serverVersion: "test" });
    for (const versionHeader of [true, false]) {
      const res = await handler.fetch(msRequest("server/discover", {}, { cid: "cid-omp", versionHeader }));
      const body = await rpc(res);
      expect({ versionHeader, status: res.status, error: body.error }).toEqual({ versionHeader, status: 200, error: undefined });
      expect(body.result?.supportedVersions).toContain("2026-07-28");
    }
  });

  it("lists only the conversation's catalog, with cache hints", async () => {
    const handler = createHarnessMcpHandler(backend(), { serverVersion: "test" });
    const own = await rpc(await handler.fetch(msRequest("tools/list", {}, { cid: "cid-omp" })));
    expect((own.result?.tools as HarnessTool[]).map((t) => t.name)).toEqual(["read"]);
    expect(own.result?.ttlMs).toBe(0);
    expect(own.result?.cacheScope).toBe("private");
    const other = await rpc(await handler.fetch(msRequest("tools/list", {}, { cid: "cid-unknown" })));
    expect(other.result?.tools).toEqual([]);
  });

  it("delivers an advertised call to the backend and returns its result", async () => {
    const b = backend();
    const handler = createHarnessMcpHandler(b, { serverVersion: "test" });
    const res = await handler.fetch(msRequest("tools/call", { name: "read", arguments: { path: "/tmp/a" } }, { cid: "cid-omp", name: "read" }));
    const body = await rpc(res);
    expect(body.result?.content).toEqual([{ type: "text", text: "read /tmp/a" }]);
    expect(body.result?.isError).toBeFalsy();
    expect(b.calls).toEqual([{ cid: "cid-omp", name: "read", args: { path: "/tmp/a" } }]);
  });

  it("hard-rejects a tool outside the conversation's catalog without calling the harness", async () => {
    const b = backend();
    const handler = createHarnessMcpHandler(b, { serverVersion: "test" });
    const body = await rpc(await handler.fetch(msRequest("tools/call", { name: "read_file", arguments: { path: "/tmp/a" } }, { cid: "cid-omp", name: "read_file" })));
    expect(body.result?.isError).toBe(true);
    expect(b.calls).toEqual([]);
  });

  it("keeps a parked call alive with SSE keepalive comments until the harness answers", async () => {
    const answer = Promise.withResolvers<HarnessToolResult>();
    const handler = createHarnessMcpHandler(backend({ callTool: () => answer.promise }), { serverVersion: "test", keepAliveMs: 20 });
    const res = await handler.fetch(msRequest("tools/call", { name: "read", arguments: { path: "/tmp/a" } }, { cid: "cid-omp", name: "read" }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!/^:/m.test(seen)) seen += decoder.decode((await reader.read()).value, { stream: true });
    answer.resolve({ content: [{ type: "text", text: "late result" }] });
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen += decoder.decode(chunk.value, { stream: true });
    expect(seen).toContain("late result");
  });

  it("aborts the harness call when Microsoft closes the request", async () => {
    const aborted = Promise.withResolvers<void>();
    const handler = createHarnessMcpHandler(backend({
      callTool: ({ signal }) => {
        const pending = Promise.withResolvers<HarnessToolResult>();
        signal.addEventListener("abort", () => { aborted.resolve(); pending.reject(signal.reason); });
        return pending.promise;
      },
    }), { serverVersion: "test", keepAliveMs: 20 });
    const client = new AbortController();
    const res = await handler.fetch(msRequest("tools/call", { name: "read", arguments: { path: "/tmp/a" } }, { cid: "cid-omp", name: "read", signal: client.signal }));
    const reader = res.body!.getReader();
    await reader.read();
    client.abort();
    await reader.cancel();
    await aborted.promise;
  });
});
