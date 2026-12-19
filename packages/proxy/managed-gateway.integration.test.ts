import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const THROTTLE_PROBE = "local fixture throttle probe";
const THROTTLED = { error: { type: "rate_limit_error", code: "m365_throttled", message: "Fixture account throttled" } };
const SSE_PRELUDE = { choices: [{ index: 0, delta: { role: "assistant" } }] };
const INCOMPLETE_SSE_PROBE = "local fixture incomplete SSE probe";
const servers: Server[] = [];
const workers = new Map<string, {
  port: number;
  requests: Array<{ body: unknown; headers: Record<string, string | string[] | undefined> }>;
  prepares: Array<{ body: unknown; headers: Record<string, string | string[] | undefined> }>;
}>();
const fallbackStreamGates = new Map<string, { released: Promise<void>; release(): void }>();

const prepareGates = new Map<string, {
  remaining: number;
  started: Promise<void>;
  start(): void;
  released: Promise<void>;
  release(): void;
}>();
let generatedThreadId = 0;
const rechargeWaits = new Map<string, number>();
const accountKeys = new Map([["included", "1".repeat(64)], ["premium", "2".repeat(64)]]);
let clockFile = "";
let gatewayClock = 0;

async function setGatewayClock(now: number): Promise<void> {
  gatewayClock = now;
  await writeFile(clockFile, String(now));
}

function blockPrepares(profile: string, count: number) {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  prepareGates.set(profile, {
    remaining: count,
    started: started.promise,
    start: started.resolve,
    released: released.promise,
    release: released.resolve,
  });
  return { started: started.promise, release: released.resolve };
}
let gateway: ChildProcess | undefined;
let gatewayLog = "";
let baseUrl = "";
let configDir = "";
let activeRequests = 0;
let maxConcurrentRequests = 0;

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port");
  return address.port;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port");
  const { port } = address;
  const closed = once(server, "close");
  server.close();
  await closed;
  return port;
}

// The delay is intentional: separate HTTP fixture requests must overlap in real time.
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

// Readiness is polled because the built Nitro process has no stable startup event contract.
async function waitForGateway(child: ChildProcess, url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Gateway exited ${child.exitCode}:\n${gatewayLog}`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {}
    await delay(50);
  }
  child.kill("SIGTERM");
  throw new Error(`Gateway did not become ready:\n${gatewayLog}`);
}

function startFixture(profile: string) {
  const requests: Array<{ body: unknown; headers: Record<string, string | string[] | undefined> }> = [];
  const prepares: Array<{ body: unknown; headers: Record<string, string | string[] | undefined> }> = [];
  let port = 0;
  const ready = listen((req, res) => {
    if (req.method === "GET" && req.url === "/_internal/readiness") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ profile, authReady: true, recharge: { account: accountKeys.get(profile), waitMs: rechargeWaits.get(profile) ?? 0 }, capabilities: { backends: ["chat"], models: profile === "included" ? ["gpt-5.5", "claude-sonnet-4.6"] : ["gpt-5.5", "gpt-6.1-sol", "claude-sonnet-4.6"] } }));
      return;
    }
    if (req.method === "GET" && req.url === "/_internal/models") {
      if (req.headers["x-m365-internal-profile"] !== profile) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: (profile === "included" ? ["gpt-5.5", "claude-sonnet-4.6"] : ["gpt-5.5", "gpt-6.1-sol", "claude-sonnet-4.6"]).map(id => ({ id, object: "model", created: 0, owned_by: "microsoft" })) }));
      return;
    }
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        stream?: boolean;
        messages: Array<{ content: string }>;
      };
      if (req.url === "/_internal/prepare") {
        prepares.push({ body, headers: req.headers });
        const gate = prepareGates.get(profile);
        if (gate) {
          gate.remaining -= 1;
          if (gate.remaining === 0) gate.start();
          await Promise.race([gate.released, once(res, "close")]);
          if (prepareGates.get(profile) === gate) prepareGates.delete(profile);
          if (res.destroyed) return;
        }
        const threadId = req.headers["x-m365-internal-thread-id"];
        if (req.headers["x-m365-internal-profile"] !== profile || typeof threadId !== "string") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "unauthorized_worker_request" } }));
          return;
        }
        // These are opaque synthetic fixture IDs. Production IDs are returned by SessionPool.prepareManagedThread.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ threadId, sessionId: `fixture-session-${profile}-${threadId}`, conversationId: `fixture-conversation-${profile}-${threadId}` }));
        return;
      }
      requests.push({ body, headers: req.headers });
      const hasThread = typeof req.headers["x-m365-internal-thread-id"] === "string";
      const hasSession = typeof req.headers["x-m365-internal-session-id"] === "string";
      const hasConversation = typeof req.headers["x-m365-internal-conversation-id"] === "string";
      if (req.headers["x-m365-internal-profile"] !== profile ||
          (hasThread && (!hasSession || !hasConversation)) ||
          (!hasThread && (hasSession || hasConversation))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "invalid_worker_envelope" } }));
        return;
      }
      if (body.messages[0]?.content === THROTTLE_PROBE) {
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream", "retry-after": "60", connection: "close" });
          res.write(`data: ${JSON.stringify(SSE_PRELUDE)}\n\n`);
          setImmediate(() => res.end(`data: ${JSON.stringify(THROTTLED)}\n\ndata: [DONE]\n\n`));
        } else {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "60", connection: "close" });
          res.end(JSON.stringify(THROTTLED));
        }
        return;
      }
      if (body.messages[0]?.content === INCOMPLETE_SSE_PROBE && body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify(SSE_PRELUDE)}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
        return;
      }
      const opener = body.messages[0]?.content;
      const fallbackGate = opener ? fallbackStreamGates.get(opener) : undefined;
      if (fallbackGate && body.messages.length === 1) {
        const tool_calls = [1, 2].map((index) => ({
          index: index - 1, id: `${profile}-${opener}-${index}`, type: "function",
          function: { name: "read", arguments: "{}" },
        }));
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const frame = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: "tool_calls" }] })}\n\n`;
          res.write(frame.slice(0, 20));
          setImmediate(() => res.write(frame.slice(20)));
          await Promise.race([fallbackGate.released, once(res, "close")]);
          if (!res.destroyed) res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls }, finish_reason: "tool_calls" }] }));
        }
        return;
      }
      if (body.messages[0]?.content === "Start tool work") {
        const tool_calls = [{ id: "waiting", type: "function", function: { name: "work", arguments: "{}" } }];
        const finish_reason = "tool_calls";
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason }] })}\n\ndata: [DONE]\n\n`);
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", tool_calls }, finish_reason }] }));
        }
        return;
      }
      const { model } = body;
      activeRequests += 1;
      maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
      await delay(120);
      activeRequests -= 1;
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ fixture: profile, model }));
    });
  }).then((value) => { port = value; workers.set(profile, { port, requests, prepares }); });
  return { ready, requests, get port() { return port; } };
}

async function postChat(
  model: string,
  extraHeaders: Record<string, string> = {},
  { content = "local fixture request", stream, signal, messages = [{ role: "user", content }] }: {
    content?: string; stream?: boolean; signal?: AbortSignal; messages?: Array<{ role: string; content?: string; tool_calls?: unknown[] }>;
  } = {},
) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(Object.hasOwn(extraHeaders, "x-m365-thread-id") ? {} : { "x-m365-thread-id": `fixture-thread-${++generatedThreadId}` }),
      ...extraHeaders,
    },
    body: JSON.stringify({ model, stream, messages }),
    signal,
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.closeAllConnections();
  server.close();
  await closed;
}

describe("managed fixed gateway over built Nitro", () => {
  beforeAll(async () => {
    const included = startFixture("included");
    const premium = startFixture("premium");
    await Promise.all([included.ready, premium.ready]);

    configDir = await mkdtemp(join(tmpdir(), "m365-managed-gateway-"));
    clockFile = join(configDir, "gateway-clock.txt");
    gatewayClock = Date.now();
    await writeFile(clockFile, String(gatewayClock));
    const clockShim = join(configDir, "clock.mjs");
    await writeFile(clockShim, [
      'import { readFileSync } from "node:fs";',
      'const realNow = Date.now.bind(Date);',
      'Date.now = () => {',
      '  try {',
      '    const controlled = Number(readFileSync(process.env.M365_TEST_CLOCK_FILE, "utf8"));',
      '    if (Number.isFinite(controlled)) return controlled;',
      '  } catch {}',
      '  return realNow();',
      '};',
      "",
    ].join("\n"));
    const port = await freePort();
    const configPath = join(configDir, "profiles.json");
    await writeFile(configPath, JSON.stringify({
      routing: { mode: "auto", port },
      profiles: {
        included: { port: included.port, models: ["gpt-5.5", "claude-sonnet-4.6"] },
        premium: { port: premium.port, models: ["gpt-5.5", "gpt-6.1-sol", "claude-sonnet-4.6"] },
      },
    }));

    baseUrl = `http://127.0.0.1:${port}`;
    const env = { ...process.env };
    delete env.M365_PROFILE;
    Object.assign(env, {
      M365_ROLE: "gateway",
      M365_PROFILES_FILE: configPath,
      M365_BACKENDS: "chat",
      M365_ROUTING_MODE: "auto",
      M365_AVOID_THROTTLING: "1",
      M365_THREAD_OWNERSHIP_FILE: join(configDir, "thread-ownership.json"),
      M365_TEST_CLOCK_FILE: clockFile,
      PORT: String(port),
      NITRO_PORT: String(port),
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
    });
    gateway = spawn(process.execPath, ["--import", clockShim, resolve("packages/proxy/bin/m365-proxy.mjs"), String(port)], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    gateway.stdout?.on("data", (chunk: Buffer) => { gatewayLog += chunk.toString("utf8"); });
    gateway.stderr?.on("data", (chunk: Buffer) => { gatewayLog += chunk.toString("utf8"); });
    await waitForGateway(gateway, baseUrl);
  }, 20_000);

  afterAll(async () => {
    if (gateway) await stopChild(gateway);
    await Promise.all(servers.map(stopServer));
    if (configDir) await rm(configDir, { recursive: true, force: true });
  });

  it("routes cold explicit groups to their intended workers and discovers a shared model in both groups", async () => {
    const [included, premium] = await Promise.all([
      postChat("included/gpt-5.5", { "x-m365-internal-profile": "premium" }),
      postChat("premium/gpt-5.5"),
    ]);
    expect(included.status).toBe(200);
    expect(premium.status).toBe(200);
    expect(await included.json()).toMatchObject({ fixture: "included", model: "gpt-5.5" });
    expect(await premium.json()).toMatchObject({ fixture: "premium", model: "gpt-5.5" });

    const includedRequest = workers.get("included")!.requests[0]!;
    const premiumRequest = workers.get("premium")!.requests[0]!;
    expect(includedRequest.headers["x-m365-internal-profile"]).toBe("included");
    expect(premiumRequest.headers["x-m365-internal-profile"]).toBe("premium");
    const response = await fetch(`${baseUrl}/v1/models`);
    expect(response.status).toBe(200);
    const models = await response.json();
    const ids = models.data.map((model: { id: string }) => model.id);
    expect(ids).toEqual(["gpt-5.5", "claude-sonnet-4.6", "gpt-6.1-sol"]);
    expect(ids.every((id: string) => !id.startsWith("included/") && !id.startsWith("premium/"))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.some((id: string) => id.includes("(code)"))).toBe(false);
  });

  it.each([false, true])("does not hand off after a tool-call response (stream=%s)", async (stream) => {
    const headers = { "x-m365-thread-id": `recharge-tool-${stream}` };
    const first = { role: "user", content: "Start tool work" };
    const response = await postChat("included/gpt-5.5", headers, { messages: [first], stream });
    expect(response.status).toBe(200);
    await response.text();
    const clock = gatewayClock;
    const count = workers.get("premium")!.requests.length;
    try {
      rechargeWaits.set("included", 30_000);
      await setGatewayClock(clock + 2_000);
      const followup = await postChat("gpt-5.5", headers, { messages: [first,
        { role: "assistant", content: "No tools were called." }, { role: "user", content: "Continue." },
      ] });
      expect(followup.status).toBe(503);
      expect(await followup.json()).toMatchObject({ error: { code: "managed_profile_recharging" } });
      expect(workers.get("premium")!.requests).toHaveLength(count);
    } finally {
      rechargeWaits.clear();
      await setGatewayClock(clock + 4_000);
    }
  });

  it("rotates a comparable transcript before dispatch, then keeps its destination after recharge", async () => {
    const source = workers.get("included")!;
    const dest = workers.get("premium")!;
    const headers = { "x-m365-thread-id": "recharge-handoff" };
    const first = { role: "user", content: "Remember the project code is fern." };
    expect((await postChat("included/gpt-5.5", headers, { messages: [first] })).status).toBe(200);
    const original = source.requests.at(-1)!;
    const messages = [first, { role: "assistant", content: "Stored: fern." }, { role: "user", content: "What is it?" }];
    const clock = gatewayClock;
    try {
      rechargeWaits.set("included", 30_000);
      await setGatewayClock(clock + 2_000);
      const misplaced = await postChat("gpt-5.5", headers, { content: "Missing history" });
      expect(misplaced.status).toBe(503);
      expect(misplaced.headers.get("retry-after")).toBe("30");
      const pending = await postChat("gpt-5.5", headers, { messages: [first,
        { role: "assistant", tool_calls: [{ id: "waiting", function: { name: "work", arguments: "{}" } }] }, messages[2]!,
      ] });
      expect(pending.status).toBe(503);
      expect(source.requests.at(-1)).toBe(original);
      const fresh = await postChat("gpt-5.5");
      expect(fresh.headers.get("x-m365-profile")).toBe("premium");
      const moved = await postChat("gpt-5.5", headers, { messages });
      expect(moved.status).toBe(200);
      expect(moved.headers.get("x-m365-profile")).toBe("premium");
      expect(source.requests.at(-1)).toBe(original);
      const handoff = dest.requests.at(-1)!;
      expect(handoff.body).toMatchObject({ messages });
      expect(handoff.headers["x-m365-internal-conversation-id"]).not.toBe(original.headers["x-m365-internal-conversation-id"]);
      rechargeWaits.clear();
      await setGatewayClock(clock + 4_000);
      const followup = await postChat("gpt-5.5", headers, { messages });
      expect(followup.headers.get("x-m365-profile")).toBe("premium");
      expect(dest.requests.at(-1)!.headers["x-m365-internal-conversation-id"]).toBe(handoff.headers["x-m365-internal-conversation-id"]);
      rechargeWaits.set("premium", 30_000);
      await setGatewayClock(clock + 6_000);
      expect((await postChat("gpt-5.5")).headers.get("x-m365-profile")).toBe("included");
    } finally {
      rechargeWaits.clear();
      await setGatewayClock(clock + 8_000);
    }
  });

  it.each([
    { format: "JSON", stream: false },
    { format: "SSE", stream: true },
  ])("routes around a synthetic $format throttle only for a new thread and keeps the throttled thread pinned", async ({ stream }) => {
    const throttleThread = `pinned-throttle-thread-${stream ? "sse" : "json"}`;
    const throttled = await postChat("premium/gpt-5.5", { "x-m365-thread-id": throttleThread }, {
      content: THROTTLE_PROBE,
      stream,
    });
    if (stream) {
      expect(throttled.status).toBe(200);
      expect(await throttled.text()).toContain(JSON.stringify(THROTTLED));
    } else {
      expect(throttled.status).toBe(429);
      expect(await throttled.json()).toMatchObject({ error: { code: "m365_throttled" } });
    }

    const newThread = await postChat("gpt-5.5", { "x-m365-thread-id": `after-throttle-${stream ? "sse" : "json"}` }, {
      content: "new thread after throttle",
    });
    expect(newThread.status).toBe(200);
    expect(await newThread.json()).toMatchObject({ fixture: "included" });

    const pinnedRetry = await postChat("gpt-5.5", { "x-m365-thread-id": throttleThread }, {
      content: "continuation stays on owner",
    });
    expect(pinnedRetry.status).toBe(200);
    expect(await pinnedRetry.json()).toMatchObject({ fixture: "premium" });
  });

  it("rejects explicit profile and model conflicts for an owned thread without dispatch", async () => {
    const threadId = "conflict-thread";
    const first = await postChat("included/gpt-5.5", { "x-m365-thread-id": threadId });
    expect(first.status).toBe(200);
    const before = [...workers.values()].reduce((total, worker) => total + worker.requests.length, 0);
    const profileConflict = await postChat("premium/gpt-5.5", { "x-m365-thread-id": threadId });
    const modelConflict = await postChat("included/gpt-6.1-sol", { "x-m365-thread-id": threadId });
    expect(profileConflict.status).toBe(409);
    expect(modelConflict.status).toBe(409);
    expect(await profileConflict.json()).toMatchObject({ error: { code: "managed_thread_conflict" } });
    expect(await modelConflict.json()).toMatchObject({ error: { code: "managed_thread_conflict" } });
    expect([...workers.values()].reduce((total, worker) => total + worker.requests.length, 0)).toBe(before);
  });

  it("rejects an explicitly empty thread ID header and falls back to usual fingerprint routing when omitted", async () => {
    const before = [...workers.values()].reduce((total, worker) => total + worker.requests.length + worker.prepares.length, 0);
    const response = await postChat("gpt-5.5", { "x-m365-thread-id": "" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "managed_thread_id_required" } });
    expect([...workers.values()].reduce((total, worker) => total + worker.requests.length + worker.prepares.length, 0)).toBe(before);

    const fallbackFirst = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", messages: [{ role: "user", content: "fallback without thread id" }] }),
    });
    expect(fallbackFirst.status).toBe(200);
    const firstJson = await fallbackFirst.json();
    expect(["included", "premium"]).toContain(firstJson.fixture);

    const fallbackSecond = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        messages: [
          { role: "user", content: "fallback without thread id" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "follow up" },
        ],
      }),
    });
    expect(fallbackSecond.status).toBe(200);
    expect(await fallbackSecond.json()).toMatchObject({ fixture: firstJson.fixture });
  });

  it.each([false, true])("pins fast parallel tool results to their owner (stream=%s)", async (stream) => {
    const opener = `fallback-parallel-${stream}`;
    const gate = Promise.withResolvers<void>();
    fallbackStreamGates.set(opener, { released: gate.promise, release: gate.resolve });
    const first = { role: "user", content: opener };
    const send = (model: string, messages: unknown[], streaming = false) => fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: streaming, messages }),
    });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const initial = await send("included/gpt-5.5", [first], stream);
      expect(initial.status).toBe(200);
      if (stream) {
        reader = initial.body!.getReader();
        const decoder = new TextDecoder();
        let frames = "";
        while (!frames.includes("\n\n")) {
          const part = await reader.read();
          expect(part.done).toBe(false);
          frames += decoder.decode(part.value, { stream: true });
        }
        expect(frames).toContain(`included-${opener}-2`);
      } else {
        expect(await initial.json()).toMatchObject({ choices: [{ finish_reason: "tool_calls" }] });
      }
      const calls = [1, 2].map((index) => ({
        id: `included-${opener}-${index}`, type: "function", function: { name: "read", arguments: "{}" },
      }));
      const resume = (ids: string[]) => [first, { role: "assistant", tool_calls: calls },
        ...ids.map((id) => ({ role: "tool", tool_call_id: id, content: "file contents" })),
      ];
      const wrongProfile = await send("premium/gpt-5.5", resume([calls[0]!.id]));
      expect(wrongProfile.status).toBe(409);
      const unknown = await send("gpt-5.5", resume(["unknown-call"]));
      expect(unknown.status).toBe(409);
      const mixed = await send("gpt-5.5", resume([calls[0]!.id, "unknown-call"]));
      expect(mixed.status).toBe(409);
      const [left, right] = await Promise.all(calls.map((call) => send("gpt-5.5", resume([call.id]))));
      for (const response of [left, right]) {
        expect(response.status).toBe(200);
        expect(response.headers.get("x-m365-profile")).toBe("included");
        expect(await response.json()).toMatchObject({ fixture: "included" });
      }
      const batch = await send("gpt-5.5", resume(calls.map((call) => call.id)));
      expect(batch.status).toBe(200);
      expect(await batch.json()).toMatchObject({ fixture: "included" });
    } finally {
      gate.resolve();
      if (reader) {
        while (!(await reader.read()).done) { /* Drain the delayed original response. */ }
        reader.releaseLock();
      }
      fallbackStreamGates.delete(opener);
    }
  });

  it.each(["marker", "metadata"])("routes auxiliary %s requests to included Sonnet without changing main affinity", async (classification) => {
    const first = { role: "user", content: `aux-isolation-${classification}` };
    const send = (model: string, messages: unknown[], extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages, ...extra }),
    });
    const original = await send("included/gpt-5.5", [first]);
    expect(original.status).toBe(200);
    await original.text();
    const messages = [first, { role: "assistant", content: "Task completed." }, { role: "user", content:
      classification === "marker" ? "<composer-prediction>Suggest a next step.</composer-prediction>" : "Suggest a next step.",
    }];
    const extra = classification === "metadata" ? { metadata: { omp_request_class: "side" } } : {};
    const side = await send("included/gpt-6.1-sol", messages, extra, { "x-m365-thread-id": `aux-main-${classification}` });
    expect(side.status).toBe(200);
    expect(await side.json()).toMatchObject({ fixture: "included", model: "claude-sonnet-4.6" });
    expect(workers.get("included")!.requests.at(-1)!.headers["x-m365-internal-thread-id"]).toBeUndefined();
    const autoSide = await send("gpt-6.1-sol", messages, extra);
    expect(autoSide.status).toBe(200);
    expect(await autoSide.json()).toMatchObject({ model: "claude-sonnet-4.6" });
    const unauthorizedSide = await send("unknown/gpt-6.1-sol", messages, extra);
    expect(unauthorizedSide.status).toBe(403);
    const conflict = await send("premium/gpt-5.5", [first, { role: "assistant", content: "Task completed." }, { role: "user", content: "Continue the task." }]);
    expect(conflict.status).toBe(409);
    const main = await send("gpt-5.5", [first, { role: "assistant", content: "Task completed." }, { role: "user", content: "Continue the task." }]);
    expect(main.status).toBe(200);
    expect(await main.json()).toMatchObject({ fixture: "included", model: "gpt-5.5" });
  });

  it("routes a bare auto model to one eligible worker for a stable thread", async () => {
    const threadId = "auto-thread-first";
    const before = [...workers.values()].reduce((total, worker) => total + worker.requests.length, 0);
    const first = await postChat("gpt-5.5", { "x-m365-thread-id": threadId }, {
      content: "first auto turn",
    });
    expect(first.status).toBe(200);
    const firstResult = await first.json();
    expect(["included", "premium"]).toContain(firstResult.fixture);
    const second = await postChat("gpt-5.5", { "x-m365-thread-id": threadId }, {
      content: "same owned thread",
    });
    expect(second.status).toBe(200);
    const secondResult = await second.json();
    expect(secondResult).toMatchObject({ fixture: firstResult.fixture });
    expect(JSON.stringify(firstResult)).not.toContain("fixture-session");
    expect(JSON.stringify(secondResult)).not.toContain("fixture-conversation");
    const firstWorker = workers.get(firstResult.fixture)!;
    const secondWorkerRequest = firstWorker.requests.at(-1)!;
    expect(secondWorkerRequest.headers["x-m365-internal-thread-id"]).toBe(threadId);
    expect(secondWorkerRequest.headers["x-m365-internal-session-id"]).toBe(`fixture-session-${firstResult.fixture}-${threadId}`);
    expect(firstWorker.prepares.filter(({ headers }) => headers["x-m365-internal-thread-id"] === threadId)).toHaveLength(1);
    expect([...workers.values()].reduce((total, worker) => total + worker.requests.length, 0)).toBe(before + 2);
  });

  it("exposes localhost diagnostics without credentials and has no admin mutation routes", async () => {
    const before = [...workers.values()].reduce((total, worker) => total + worker.requests.length, 0);
    const response = await fetch(`${baseUrl}/admin`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const snapshot = await response.json();
    expect(snapshot.profiles.map((profile: { name: string; models: string[] }) => [profile.name, profile.models])).toEqual([
      ["included", ["gpt-5.5", "claude-sonnet-4.6"]],
      ["premium", ["gpt-5.5", "gpt-6.1-sol", "claude-sonnet-4.6"]],
    ]);
    expect(Array.isArray(snapshot.conversations)).toBe(true);
    expect(Array.isArray(snapshot.events)).toBe(true);
    expect(typeof snapshot.metrics.requests).toBe("number");
    expect(JSON.stringify(snapshot)).not.toContain("conversationId");

    const ui = await fetch(`${baseUrl}/admin/ui`);
    expect(ui.status).toBe(200);
    expect(ui.headers.get("content-type")).toContain("text/html");
    expect(ui.headers.get("cache-control")).toBe("no-store");
    const html = await ui.text();
    expect(html).toContain("workerModels");
    expect(html).not.toContain("Gateway admin key");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");

    const mutateProfile = await fetch(`${baseUrl}/admin/profiles/premium`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }),
    });
    const mutateConversation = await fetch(`${baseUrl}/admin/conversations/nonexistent`, { method: "DELETE" });
    expect([404, 405]).toContain(mutateProfile.status);
    expect([404, 405]).toContain(mutateConversation.status);
    const unchanged = await fetch(`${baseUrl}/admin`).then((result) => result.json());
    expect(unchanged.profiles.find((profile: { name: string }) => profile.name === "premium").enabled).toBe(true);
    expect([...workers.values()].reduce((total, worker) => total + worker.requests.length, 0)).toBe(before);
  });

  it("routes a model regardless of its former profile allow-list", async () => {
    const before = workers.get("included")!.requests.length;
    const response = await postChat("included/gpt-6.1-sol");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      fixture: "included",
      model: "gpt-6.1-sol",
    });
    expect(workers.get("included")!.requests.length).toBe(before + 1);
  });

  it("keeps concurrent explicit requests isolated across both workers", async () => {
    maxConcurrentRequests = 0;
    const [included, premium] = await Promise.all([
      postChat("included/gpt-5.5"),
      postChat("premium/gpt-6.1-sol"),
    ]);
    expect(included.status).toBe(200);
    expect(premium.status).toBe(200);
    expect(maxConcurrentRequests).toBeGreaterThanOrEqual(2);
    const includedModel = workers.get("included")!.requests.at(-1)?.body;
    const premiumModel = workers.get("premium")!.requests.at(-1)?.body;
    expect(includedModel && typeof includedModel === "object" && "model" in includedModel ? includedModel.model : undefined).toBe("gpt-5.5");
    expect(premiumModel && typeof premiumModel === "object" && "model" in premiumModel ? premiumModel.model : undefined).toBe("gpt-6.1-sol");
  });

  it.each(["JSON", "SSE"])("returns a synthetic %s throttle without retrying or switching accounts", async (format) => {
    const included = workers.get("included")!;
    const premium = workers.get("premium")!;
    // Both accounts can serve this model, and the alternate is reachable.
    const healthy = await postChat("included/gpt-5.5");
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ fixture: "included" });
    const includedBefore = included.requests.length;
    const premiumBefore = premium.requests.length;

    const stream = format === "SSE";
    const response = await postChat("premium/gpt-5.5", {}, { content: THROTTLE_PROBE, stream });
    expect(response.headers.get("x-m365-profile")).toBe("premium");
    if (stream) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(await response.text()).toBe(`data: ${JSON.stringify(SSE_PRELUDE)}\n\ndata: ${JSON.stringify(THROTTLED)}\n\ndata: [DONE]\n\n`);
    } else {
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.json()).toEqual(THROTTLED);
    }
    expect(premium.requests).toHaveLength(premiumBefore + 1);
    expect(included.requests).toHaveLength(includedBefore);
  });


  it("re-enables a throttled profile when the controllable gateway clock passes Retry-After", async () => {
    const throttled = await postChat("premium/gpt-6.1-sol", { "x-m365-thread-id": "cooldown-trigger" }, {
      content: THROTTLE_PROBE,
    });
    expect(throttled.status).toBe(429);

    const beforeExpiry = await postChat("gpt-6.1-sol", { "x-m365-thread-id": "before-cooldown-expiry" });
    expect(beforeExpiry.status).toBe(503);
    expect(await beforeExpiry.json()).toMatchObject({ error: { code: "no_eligible_profile" } });

    await setGatewayClock(gatewayClock + 60_001);
    const afterExpiry = await postChat("gpt-6.1-sol", { "x-m365-thread-id": "after-cooldown-expiry" });
    expect(afterExpiry.status).toBe(200);
    expect(await afterExpiry.json()).toMatchObject({ fixture: "premium", model: "gpt-6.1-sol" });
  });

  it("treats a worker SSE EOF without [DONE] as an incomplete managed turn", async () => {
    const threadId = "incomplete-sse-thread";
    const worker = workers.get("included")!;
    const before = worker.requests.length;
    const response = await postChat("included/gpt-5.5", { "x-m365-thread-id": threadId }, {
      content: INCOMPLETE_SSE_PROBE,
      stream: true,
    });
    const responseText = await response.text();

    expect(response.status).toBe(200);
    expect(responseText).not.toContain("data: [DONE]");
    await delay(25); // let the gateway's parallel stream inspection commit the incomplete outcome
    const continuation = await postChat("gpt-5.5", { "x-m365-thread-id": threadId }, {
      content: "must not run on an incomplete worker turn",
    });
    expect(continuation.status).toBe(503);
    expect(await continuation.json()).toMatchObject({ error: { code: "managed_thread_unavailable" } });
    expect(worker.requests).toHaveLength(before + 1);
  });

  it("releases automatic placement leases when clients abort before dispatch", async () => {
    const gate = blockPrepares("premium", 1);
    const controller = new AbortController();
    const abortedRequest = postChat("gpt-6.1-sol", { "x-m365-thread-id": "aborted-thread" }, {
      content: "prepare abort",
      signal: controller.signal,
    });
    await gate.started;
    controller.abort();
    await expect(abortedRequest).rejects.toMatchObject({ name: "AbortError" });
    // Keep the worker from returning IDs until the gateway has handled the disconnect.
    await delay(50);
    expect(workers.get("premium")!.requests.some(({ body }) =>
      JSON.stringify(body).includes("prepare abort"),
    )).toBe(false);
    gate.release();

    const retry = await postChat("gpt-6.1-sol", { "x-m365-thread-id": "aborted-thread" }, { content: "retry after abort" });
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({ fixture: "premium", model: "gpt-6.1-sol" });
  });

  it("fails on a stopped target without falling back to another worker", async () => {
    const includedBefore = workers.get("included")!.requests.length;
    const premiumServer = servers[1]!;
    await stopServer(premiumServer);

    const response = await postChat("premium/gpt-6.1-sol");
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "managed_thread_unavailable" } });
    expect(workers.get("included")!.requests).toHaveLength(includedBefore);
  });
});
