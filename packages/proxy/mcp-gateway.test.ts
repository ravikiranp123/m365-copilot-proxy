import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ProxyLib from "@m365-copilot/proxy-lib";
import { clearMcpOwnerCache } from "./lib/mcp-owner-cache";

const state = vi.hoisted(() => ({
  runtime: { role: "gateway", profile: "ato" },
  registry: { profiles: {} as Record<string, { port: number; env: { M365_NATIVE_MCP_AGENT_ID: string } }> },
  owner: vi.fn(),
  readiness: vi.fn(),
  bridge: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("@m365-copilot/proxy-lib", async (importOriginal) => ({
  ...await importOriginal<typeof ProxyLib>(),
  loadProfileRegistry: () => state.registry,
}));
vi.mock("./lib/managed-runtime", () => ({ managedRuntime: () => state.runtime }));
vi.mock("./lib/managed-thread-state", () => ({ managedThreadOwnership: () => ({ lookupConversation: state.owner }) }));
vi.mock("./lib/managed-readiness", () => ({ checkManagedWorkerReadiness: state.readiness }));
vi.mock("./server-pool", () => ({ mcpBridge: { handleRequest: state.bridge, ownsConversation: () => true } }));

let handle: (event: Request) => Promise<Response>;
const agent = "shared-native-agent";
const profile = (port: number) => ({ port, env: { M365_NATIVE_MCP_AGENT_ID: agent } });
function request(headers: Record<string, string> = {}) {
  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "x-microsoft-ai-conversationid": "ordinary-cid", "x-microsoft-ai-agentid": agent, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
  return Object.assign(req, { node: { req: {
    url: "/mcp", headers: Object.fromEntries(req.headers), socket: { remoteAddress: "127.0.0.1" },
  } } });
}

beforeAll(async () => {
  vi.stubGlobal("defineEventHandler", (handler: typeof handle) => handler);
  vi.stubGlobal("toWebRequest", (event: Request) => event);
  vi.stubGlobal("getRequestHeader", (event: Request, name: string) => event.headers.get(name));
  // Exercise Nitro's loading boundary: defineEventHandler must exist before the route module loads.
  handle = (await import("./routes/mcp.post")).default as unknown as typeof handle;
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.stubEnv("M365_PROXY_KEY", "");
  vi.stubEnv("M365_PROXY_KEY_FILE", "");
  vi.resetAllMocks();
  clearMcpOwnerCache();
  vi.stubGlobal("fetch", state.fetch);
  state.runtime.role = "gateway";
  state.registry.profiles = { ato: profile(4142), stopped: profile(4147) };
  state.readiness.mockImplementation(async ({ profile }: { profile: string }) =>
    profile === "ato" ? { status: "ready", stale: false } : { status: "unavailable" });
  state.fetch.mockImplementation(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { capabilities: { tools: {} } } }));
});

afterEach(() => vi.unstubAllEnvs());

describe("gateway native MCP callbacks", () => {
  it("routes ordinary discovery to the ready worker despite stopped profiles sharing its agent", async () => {
    const response = await handle(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { capabilities: { tools: {} } } });
    expect(state.fetch).toHaveBeenCalledWith("http://127.0.0.1:4142/mcp", expect.objectContaining({ method: "POST" }));
    const forwarded = state.fetch.mock.calls[0][1].headers as Headers;
    expect(forwarded.get("x-m365-internal-profile")).toBe("ato");
  });

  it("rejects ordinary callbacks when no ready worker owns the conversation", async () => {
    state.readiness.mockResolvedValue({ status: "ready", stale: false });
    expect((await handle(request())).status).toBe(404);
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });

  it("routes to the owning bridge with two ready workers and caches ownership", async () => {
    vi.stubEnv("M365_CORS_ORIGIN", "http://localhost");
    state.readiness.mockResolvedValue({ status: "ready", stale: false });
    state.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (typeof init.body === "string") {
        expect(new Headers(init.headers).has("content-length")).toBe(false);
        expect(new Headers(init.headers).has("transfer-encoding")).toBe(false);
        expect(new Headers(init.headers).has("content-encoding")).toBe(false);
        expect(new Headers(init.headers).has("origin")).toBe(false);
        expect(new Headers(init.headers).has("host")).toBe(false);
        expect(JSON.parse(init.body).method).toBe("server/discover");
        return Response.json({}, { headers: { "x-m365-mcp-owner": String(url.includes("4147")) } });
      }
      expect(url).toBe("http://127.0.0.1:4147/mcp");
      expect(new Headers(init.headers).has("origin")).toBe(false);
      expect(new Headers(init.headers).has("host")).toBe(false);
      return Response.json({ result: { tools: [] } });
    });
    expect((await handle(request({ "content-length": "58", "content-encoding": "identity", origin: "http://localhost" }))).status).toBe(200);
    expect(state.fetch).toHaveBeenCalledTimes(3);
    state.fetch.mockClear();
    state.readiness.mockClear();
    expect((await handle(request())).status).toBe(200);
    expect(state.readiness).not.toHaveBeenCalled();
    expect(state.fetch).toHaveBeenCalledTimes(1);
    expect(state.fetch).toHaveBeenCalledWith("http://127.0.0.1:4147/mcp", expect.anything());
  });

  it("rejects conflicting ownership claims", async () => {
    state.readiness.mockResolvedValue({ status: "ready", stale: false });
    state.fetch.mockImplementation(async () => Response.json({}, { headers: { "x-m365-mcp-owner": "true" } }));
    expect((await handle(request())).status).toBe(404);
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([{ status: "unavailable" }, { status: "auth-pending", stale: false }, { status: "ready", stale: true }])(
    "does not route ordinary callbacks to unavailable, unauthenticated or stale workers (%j)", async (readiness) => {
      state.readiness.mockResolvedValue(readiness);
      expect((await handle(request())).status).toBe(404);
      expect(state.fetch).not.toHaveBeenCalled();
    },
  );

  it("uses the managed conversation owner even with multiple ready workers", async () => {
    state.owner.mockReturnValue({ profile: "stopped" });
    const response = await handle(request());
    expect(response.status).toBe(200);
    expect(state.fetch).toHaveBeenCalledWith("http://127.0.0.1:4147/mcp", expect.anything());
    expect(state.readiness).not.toHaveBeenCalled();
  });

  it("rejects an agent that differs from the managed conversation owner's", async () => {
    state.owner.mockReturnValue({ profile: "ato" });
    expect((await handle(request({ "x-microsoft-ai-agentid": "wrong-agent" }))).status).toBe(403);
    expect(state.fetch).not.toHaveBeenCalled();
  });

  it("returns an upstream error when the selected worker becomes unreachable", async () => {
    state.fetch.mockRejectedValue(new Error("connection refused"));
    expect((await handle(request())).status).toBe(502);
  });

  it("keeps worker callbacks on the local MCP bridge", async () => {
    state.runtime.role = "worker";
    state.bridge.mockResolvedValue(Response.json({ result: { tools: [] } }));
    expect(await (await handle(request({ "x-m365-internal-profile": "ato" }))).json()).toEqual({ result: { tools: [] } });
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.readiness).not.toHaveBeenCalled();
  });
});
