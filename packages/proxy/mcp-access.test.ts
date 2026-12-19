import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ProxyLib from "@m365-copilot/proxy-lib";

const state = vi.hoisted(() => ({
  runtime: { role: "gateway", profile: "ato" },
  registry: { profiles: {} as Record<string, { port: number; env: { M365_NATIVE_MCP_AGENT_ID: string } }> },
  owner: vi.fn(), readiness: vi.fn(), bridge: vi.fn(),
}));
vi.mock("@m365-copilot/proxy-lib", async (importOriginal) => ({
  ...await importOriginal<typeof ProxyLib>(),
  loadProfileRegistry: () => state.registry,
}));
vi.mock("./lib/managed-runtime", () => ({ managedRuntime: () => state.runtime }));
vi.mock("./lib/managed-thread-state", () => ({ managedThreadOwnership: () => ({ lookupConversation: state.owner }) }));
vi.mock("./lib/managed-readiness", () => ({ checkManagedWorkerReadiness: state.readiness }));
vi.mock("./server-pool", () => ({ mcpBridge: { handleRequest: state.bridge, ownsConversation: () => true } }));

const servers: Server[] = [];
let gatewayUrl = "";
let workerUrl = "";
let dir = "";
let workerGuard: (event: unknown, profile: string) => Response | undefined;
const key = "test-shared-key";
const agent = "installed-native-agent";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "harness-auth-"));
  writeFileSync(join(dir, "key"), `${key}\n`);
  const here = dirname(fileURLToPath(import.meta.url));
  const nitro = realpathSync(join(here, "node_modules/nitropack"));
  const h3 = await import(pathToFileURL(createRequire(join(nitro, "package.json")).resolve("h3")).href);
  Object.assign(globalThis, h3);
  // Exercise Nitro's module-loading boundary: h3 globals must exist before these imports.
  const cors = (await import("./middleware/cors")).default;
  const worker = await import("./middleware/managed-worker");
  workerGuard = worker.workerMcpAccess as typeof workerGuard;
  const bare = (await import("./routes/mcp.post")).default;
  const keyed = (await import("./routes/[key]/mcp")).default;
  for (const role of ["worker", "gateway"]) {
    const app = h3.createApp();
    app.use(h3.defineEventHandler(() => {
      state.runtime.role = role;
      // Exactly the gateway-only keyfile isolation used by the process launcher.
      process.env.M365_PROXY_KEY_FILE = role === "gateway" ? join(dir, "key") : "";
    }));
    app.use(cors);
    app.use(worker.default);
    app.use("/mcp", bare);
    app.use("/", keyed);
    const server = createServer(h3.toNodeListener(app));
    servers.push(server);
    const listening = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected ephemeral port");
    if (role === "worker") {
      workerUrl = `http://127.0.0.1:${address.port}`;
      state.registry.profiles = { ato: { port: address.port, env: { M365_NATIVE_MCP_AGENT_ID: agent } } };
    } else gatewayUrl = `http://127.0.0.1:${address.port}`;
  }
});
beforeEach(() => {
  vi.stubEnv("M365_PROXY_KEY", "");
  vi.stubEnv("M365_PROXY_KEY_FILE", "");
  vi.stubEnv("M365_CORS_ORIGIN", "");
  vi.clearAllMocks();
  state.owner.mockReturnValue(undefined);
  state.readiness.mockResolvedValue({ status: "ready", stale: false });
  state.bridge.mockImplementation(async (req: Request) => {
    const body = await req.json();
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
  });
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await Promise.all(servers.map((server) => {
    const closed = Promise.withResolvers<void>();
    server.close((error) => error ? closed.reject(error) : closed.resolve());
    return closed.promise;
  }));
  if (dir) rmSync(dir, { recursive: true, force: true });
});
function callback(base: string, path: string, rpcMethod = "ping", headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, {
    method: "POST", headers: {
      "content-type": "application/json", "x-microsoft-ai-conversationid": "cid", "x-microsoft-ai-agentid": agent, ...headers,
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: rpcMethod }),
  });
}

describe("Nitro shared-key MCP ingress", () => {
  it.each(["server/discover", "initialize", "tools/list", "tools/call", "ping", "notifications/initialized"])(
    "authenticates %s before owner, registry readiness and bridge dispatch", async (method) => {
      const response = await callback(gatewayUrl, "/wrong/mcp", method, { authorization: `Bearer ${key}` });
      expect(response.status).toBe(401);
      expect(state.owner).not.toHaveBeenCalled();
      expect(state.readiness).not.toHaveBeenCalled();
      expect(state.bridge).not.toHaveBeenCalled();
      expect(await response.text()).not.toContain(key);
    },
  );
  it("forwards the exact authenticated path over loopback with only the selected profile envelope", async () => {
    const response = await callback(gatewayUrl, `/${key}/mcp`, "ping", {
      authorization: `Bearer ${key}`, "x-api-key": key,
      "x-m365-internal-profile": "spoofed", "x-m365-internal-thread-id": "spoofed-thread",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const req = state.bridge.mock.calls[0][0] as Request;
    expect(new URL(req.url).pathname).toBe(`/${key}/mcp`);
    expect(req.headers.get("x-m365-internal-profile")).toBe("ato");
    expect(req.headers.has("x-m365-internal-thread-id")).toBe(false);
    expect(req.headers.has("authorization")).toBe(false);
    expect(req.headers.has("x-api-key")).toBe(false);
  });
  it.each(["GET", "POST", "DELETE", "OPTIONS"])("denies public bare /mcp for %s even with correct headers", async (method) => {
    const response = await fetch(`${gatewayUrl}/mcp`, { method, headers: { authorization: `Bearer ${key}`, "x-api-key": key } });
    expect(response.status).toBe(401);
    expect(state.owner).not.toHaveBeenCalled();
    expect(state.bridge).not.toHaveBeenCalled();
  });
  it.each(["GET", "DELETE", "OPTIONS"])("guards keyed %s before method dispatch", async (method) => {
    expect((await fetch(`${gatewayUrl}/wrong/mcp`, { method })).status).toBe(401);
    expect((await fetch(`${gatewayUrl}/${key}/mcp`, { method })).status).toBe(method === "OPTIONS" ? 204 : 405);
    expect(state.owner).not.toHaveBeenCalled();
    expect(state.bridge).not.toHaveBeenCalled();
  });
  it.each([
    `/${key}%2fmcp`, `/${key}%5cmcp`, `/${key}%252fmcp`, `/${key}/mcp/extra`,
    `/extra/${key}/mcp`, `//${key}/mcp`, `/${key}/mcp/`, `/${key}/%6dcp`, `/%ZZ/mcp`,
  ])("denies malformed raw path %s without revealing a credential", async (path) => {
    const received = Promise.withResolvers<{ status: number; body: string }>();
    const url = new URL(gatewayUrl);
    const req = httpRequest({ hostname: url.hostname, port: url.port, path, method: "POST", headers: { authorization: `Bearer ${key}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8"); res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => received.resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", received.reject); req.end("not-json");
    const result = await received.promise;
    expect(result.status).toBe(401);
    expect(result.body).not.toContain(key);
    expect(state.owner).not.toHaveBeenCalled();
    expect(state.bridge).not.toHaveBeenCalled();
  });
  it.each(["/mcp", `/${key}/mcp`])("rejects direct worker callback %s without the private envelope", async (path) => {
    expect((await callback(workerUrl, path)).status).toBe(400);
    expect(state.bridge).not.toHaveBeenCalled();
    expect((await callback(workerUrl, path, "ping", { "x-m365-internal-profile": "wrong" })).status).toBe(403);
  });
  it.each(["203.0.113.10", undefined])("rejects a non-loopback worker peer (%s) despite a profile envelope", (remoteAddress) => {
    const response = workerGuard({ node: { req: { socket: { remoteAddress }, headers: { "x-m365-internal-profile": "ato" } } } }, "ato");
    expect(response?.status).toBe(403);
  });
  it("keeps the private worker endpoint unavailable on the public gateway", async () => {
    expect((await callback(gatewayUrl, "/_internal/mcp", "ping", { authorization: `Bearer ${key}`, "x-m365-internal-profile": "ato" })).status).toBe(401);
    expect(state.bridge).not.toHaveBeenCalled();
  });
});
