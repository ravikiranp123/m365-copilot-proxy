import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MANAGED_WORKER_HEADERS } from "./lib/managed-worker-transport.js";
import { MANAGED_WORKER_READINESS_PATH } from "./lib/managed-readiness.js";
import { setWorkerAuthReady } from "./lib/worker-readiness-state.js";

const runtimeState = vi.hoisted(() => ({ current: null as unknown }));
const sessionPool = vi.hoisted(() => ({
  prepareManagedThread: vi.fn((key: { threadId: string }, model: string) => ({
    ...key,
    sessionId: `session-${model}`,
    conversationId: `conversation-${model}`,
  })),
}));
vi.mock("./lib/managed-runtime", () => ({ managedRuntime: () => runtimeState.current }));
vi.mock("./server-pool", () => ({ pool: sessionPool }));

const here = dirname(fileURLToPath(import.meta.url));
let server: Server;
let baseUrl = "";
let downstreamCalls = 0;
const previousBackends = process.env.M365_BACKENDS;

beforeAll(async () => {
  // The h3 version is resolved from Nitro's dependency tree, which varies by install layout.
  const nitro = realpathSync(join(here, "node_modules/nitropack"));
  const h3 = await import(pathToFileURL(createRequire(join(nitro, "package.json")).resolve("h3")).href);
  Object.assign(globalThis, h3);
  const app = h3.createApp();
  // Nitro auto-imports these globals; import middleware after installing h3 globals.
  app.use((await import("./middleware/cors")).default);
  app.use((await import("./middleware/managed-worker")).default);
  // h3/Nitro's defineEventHandler global is installed by this local-server setup.
  app.use(MANAGED_WORKER_READINESS_PATH, (await import("./routes/_internal/readiness.get")).default);
  // This Nitro handler cannot load until h3 installs defineEventHandler above.
  app.use("/_internal/models", (await import("./routes/_internal/models.get")).default);
  app.use("/_internal/prepare", (await import("./routes/_internal/prepare.post")).default);
  app.use("/mcp", () => Response.json({ mcp: true }));
  app.use("/v1/chat/completions", () => {
    downstreamCalls += 1;
    return Response.json({ ok: true });
  });
  server = createServer(h3.toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral HTTP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  if (previousBackends === undefined) delete process.env.M365_BACKENDS;
  else process.env.M365_BACKENDS = previousBackends;
});

function requestWithHost(path: string, host: string, method = "POST"): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${baseUrl}${path}`, {
      method,
      headers: { host, "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
        [MANAGED_WORKER_HEADERS.sessionId]: "session-gpt-5.5",
        [MANAGED_WORKER_HEADERS.conversationId]: "conversation-gpt-5.5" },
    }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end(method === "POST" ? JSON.stringify({ model: "gpt-5.5" }) : undefined);
  });
}

function workerRuntime() {
  process.env.M365_BACKENDS = "chat";
  setWorkerAuthReady(false);
  runtimeState.current = {
    role: "worker",
    profile: "premium",
    registry: { profiles: { premium: { port: 4142, models: ["gpt-5.5"] } } },
    models: new Set(["gpt-5.5"]),
  };
}

describe("managed worker HTTP boundary", () => {
  it("rejects cross-origin requests before worker chat dispatch", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://rebind.example",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
        [MANAGED_WORKER_HEADERS.sessionId]: "session-gpt-5.5",
        [MANAGED_WORKER_HEADERS.conversationId]: "conversation-gpt-5.5",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(response.status).toBe(403);
    expect(downstreamCalls).toBe(0);
  });

  it("allows non-loopback Host headers such as host.docker.internal without Origin", async () => {
    for (const role of ["worker", "gateway"] as const) {
      if (role === "worker") workerRuntime();
      else runtimeState.current = { role: "gateway" };
      downstreamCalls = 0;
      expect(await requestWithHost("/v1/chat/completions", "host.docker.internal:4141")).toBe(200);
      expect(downstreamCalls).toBe(1);
    }
  });

  it.each([
    ["/_internal/readiness", "GET"],
    ["/_internal/prepare", "POST"],
  ])("rejects cross-origin access to %s", async (path, method) => {
    workerRuntime();
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        origin: "http://rebind.example",
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
      },
      ...(method === "POST" ? { body: JSON.stringify({ model: "gpt-5.5" }) } : {}),
    });
    expect(response.status).toBe(403);
  });

  it.each(["worker", "gateway"] as const)("rejects cross-origin preflight requests to %s", async (role) => {
    if (role === "worker") workerRuntime();
    else runtimeState.current = { role: "gateway" };
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "OPTIONS",
      headers: { origin: "http://rebind.example" },
    });
    expect(response.status).toBe(403);
    expect(downstreamCalls).toBe(0);
  });
  it.each(["gateway", "worker"] as const)(
    "requires a private profile envelope for worker MCP callbacks (%s)",
    async (role) => {
      workerRuntime();
      if (role === "gateway") runtimeState.current = { role: "gateway" };

      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-microsoft-ai-conversationid": "conversation-gpt-5.5",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });

      expect(response.status).toBe(role === "gateway" ? 200 : 400);
      if (role === "gateway") expect(await response.json()).toEqual({ mcp: true });
    },
  );

  it("rejects direct chat requests without an internal worker envelope", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(response.status).toBe(400);
    expect(downstreamCalls).toBe(0);
  });

  it("accepts a fallback gateway envelope without a thread identity and rejects one with partial descriptors", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const fallbackResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(fallbackResponse.status).toBe(200);
    expect(downstreamCalls).toBe(1);

    const invalidResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.sessionId]: "session-gpt-5.5",
        [MANAGED_WORKER_HEADERS.conversationId]: "conversation-gpt-5.5",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(invalidResponse.status).toBe(400);
    expect(await invalidResponse.json()).toMatchObject({ error: { code: "invalid_worker_envelope" } });
    expect(downstreamCalls).toBe(1);
  });

  it("accepts dispatch only with its exact prepared identity", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
        [MANAGED_WORKER_HEADERS.sessionId]: "session-gpt-5.5",
        [MANAGED_WORKER_HEADERS.conversationId]: "conversation-gpt-5.5",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(downstreamCalls).toBe(1);
  });

  it("prepares a managed thread with its envelope and returns worker-local IDs", async () => {
    workerRuntime();
    downstreamCalls = 0;
    sessionPool.prepareManagedThread.mockClear();
    const response = await fetch(`${baseUrl}/_internal/prepare`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      threadId: "thread-a",
      sessionId: "session-gpt-5.5",
      conversationId: "conversation-gpt-5.5",
    });
    expect(sessionPool.prepareManagedThread).toHaveBeenCalledWith(
      { threadId: "thread-a" },
      "gpt-5.5",
    );
    expect(downstreamCalls).toBe(0);
  });

  it("rejects managed dispatch without prepared IDs before the Chat handler", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [MANAGED_WORKER_HEADERS.profile]: "premium",
        [MANAGED_WORKER_HEADERS.threadId]: "thread-a",
      },
      body: JSON.stringify({ model: "gpt-5.5" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_worker_envelope" } });
    expect(downstreamCalls).toBe(0);
  });

  it("requires the expected profile envelope for readiness", async () => {
    workerRuntime();
    const response = await fetch(`${baseUrl}${MANAGED_WORKER_READINESS_PATH}`, { headers: { [MANAGED_WORKER_HEADERS.profile]: "other" } });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "worker_profile_mismatch" } });
  });

  it("reports worker auth state and configured capabilities without a caller or chat turn", async () => {
    workerRuntime();
    downstreamCalls = 0;
    setWorkerAuthReady(true);
    const response = await fetch(`${baseUrl}${MANAGED_WORKER_READINESS_PATH}`, {
      headers: {
        [MANAGED_WORKER_HEADERS.profile]: "premium",
      },
    });
    expect(response.status).toBe(200);
    const readiness = await response.json();
    expect(readiness).toMatchObject({
      profile: "premium",
      authReady: true,
      capabilities: { backends: ["chat"] },
    });
    expect(new Set(readiness.capabilities.models).size).toBe(readiness.capabilities.models.length);
    expect(downstreamCalls).toBe(0);
  });

  it("serves the approved model catalog only to the expected worker profile", async () => {
    workerRuntime();
    vi.stubEnv("M365_MODEL_POLICY", JSON.stringify({
      routes: { "claude-opus-4.8": { transport: "streamhub", scenario: "included" } },
      rules: [{ allow: { model: "claude-opus-4.8", transport: "streamhub", scenario: "included" } }],
    }));
    try {
      const denied = await fetch(`${baseUrl}/_internal/models`, { headers: { [MANAGED_WORKER_HEADERS.profile]: "other" } });
      expect(denied.status).toBe(403);
      const response = await fetch(`${baseUrl}/_internal/models`, { headers: { [MANAGED_WORKER_HEADERS.profile]: "premium" } });
      expect(response.status).toBe(200);
      expect((await response.json()).data.map((model: { id: string }) => model.id)).toEqual(["claude-opus-4.8"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports authentication pending without attempting to refresh it", async () => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}${MANAGED_WORKER_READINESS_PATH}`, {
      headers: {
        [MANAGED_WORKER_HEADERS.profile]: "premium",
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profile: "premium", authReady: false });
    expect(downstreamCalls).toBe(0);
  });

  it.each([
    ["/v1/images/generations", "POST"],
    ["/admin", "GET"],
    ["/v1/models", "GET"],
  ])("denies isolated-worker route %s", async (path, method) => {
    workerRuntime();
    downstreamCalls = 0;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        [MANAGED_WORKER_HEADERS.profile]: "premium",
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    expect(response.status).toBe(404);
    expect(downstreamCalls).toBe(0);
  });
});
