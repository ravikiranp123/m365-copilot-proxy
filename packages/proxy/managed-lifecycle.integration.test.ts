import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DISCONNECT_PROBE = "managed lifecycle disconnect probe";
const SSE_PRELUDE = { choices: [{ index: 0, delta: { role: "assistant" } }] };
const servers: Server[] = [];
let workerStreamClosed = Promise.withResolvers<void>();
let workerDispatchStarted = Promise.withResolvers<void>();
let workerGate: Promise<void> = Promise.resolve();
let holdWorkerStream = false;
let workerDisconnected = false;
let gateway: ChildProcess | undefined;
let gatewayLog = "";
let streamThread = 0;
let baseUrl = "";
let configDir = "";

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

async function waitForGateway(child: ChildProcess, url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Gateway exited ${child.exitCode}:\n${gatewayLog}`);
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {}
    // Nitro readiness must be polled over HTTP; the delay separates local retries.
    await delay(50);
  }
  child.kill("SIGTERM");
  throw new Error(`Gateway did not become ready:\n${gatewayLog}`);
}

async function postStream() {
  const threadId = `lifecycle-thread-${++streamThread}`;
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-m365-thread-id": threadId,
    },
    body: JSON.stringify({
      model: "fixture/gpt-5.5",
      stream: true,
      messages: [{ role: "user", content: DISCONNECT_PROBE }],
    }),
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

describe("managed worker streaming lifecycle", () => {
  beforeAll(async () => {
    const workerPort = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/_internal/readiness") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            profile: "fixture",
            authReady: true,
            capabilities: { backends: ["chat"], models: ["gpt-5.5"] },
          }));
          return;
        }
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/_internal/prepare") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            threadId: req.headers["x-m365-internal-thread-id"],
            sessionId: "fixture-session",
            conversationId: "fixture-conversation",
          }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ content: string }>;
        };
        if (body.messages[0]?.content !== DISCONNECT_PROBE) {
          res.writeHead(400).end();
          return;
        }
        workerDispatchStarted.resolve();
        void workerGate.then(() => {
          res.once("close", () => {
            if (!res.writableFinished) {
              workerDisconnected = true;
              workerStreamClosed.resolve();
            }
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify(SSE_PRELUDE)}\n\n`);
          if (!holdWorkerStream) res.end("data: [DONE]\n\n");
        });
      });
    });

    configDir = await mkdtemp(join(tmpdir(), "m365-managed-lifecycle-"));
    const port = await freePort();
    const profilesPath = join(configDir, "profiles.json");
    await writeFile(profilesPath, JSON.stringify({
      routing: { port, mode: "fixed" },
      profiles: {
        fixture: { port: workerPort, models: ["gpt-5.5"] },
      },
    }));

    baseUrl = `http://127.0.0.1:${port}`;
    const env = { ...process.env };
    delete env.M365_PROFILE;
    Object.assign(env, {
      M365_ROLE: "gateway",
      M365_PROFILES_FILE: profilesPath,
      M365_THREAD_OWNERSHIP_FILE: join(configDir, "threads.json"),
      M365_BACKENDS: "chat",
      M365_ROUTING_MODE: "fixed",
      M365_AVOID_THROTTLING: "1",
      PORT: String(port),
      NITRO_PORT: String(port),
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
    });
    gateway = spawn(process.execPath, [resolve("packages/proxy/bin/m365-proxy.mjs"), String(port)], {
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

  it("exposes localhost read-only diagnostics without caller identity or upstream IDs", async () => {
    const created = await postStream();
    expect(created.status).toBe(200);
    await created.text();

    const response = await fetch(`${baseUrl}/admin`);
    expect(response.status).toBe(200);
    const snapshot = await response.json();
    expect(snapshot.conversations).toHaveLength(1);
    expect(snapshot.conversations[0]).toMatchObject({ profile: "fixture", model: "gpt-5.5", status: "active", inFlight: false });
    expect(snapshot.conversations[0]).not.toHaveProperty("callerId");
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("fixture-conversation");
    expect(serialized).not.toContain("fixture-session");
    expect(serialized).not.toContain("lifecycle-thread");

    const ui = await fetch(`${baseUrl}/admin/ui`);
    expect(ui.status).toBe(200);
    expect(ui.headers.get("cache-control")).toBe("no-store");
    expect(await ui.text()).not.toContain("Gateway admin key");

    const deleted = await fetch(`${baseUrl}/admin/conversations/${encodeURIComponent(snapshot.conversations[0].id)}`, { method: "DELETE" });
    expect([404, 405]).toContain(deleted.status);
    const after = await fetch(`${baseUrl}/admin`).then((result) => result.json());
    expect(after.conversations[0]).toMatchObject({ id: snapshot.conversations[0].id, status: "active" });
  });

  it("keeps the worker stream alive until the downstream reader cancels, then closes it", async () => {
    workerDispatchStarted = Promise.withResolvers<void>();
    workerStreamClosed = Promise.withResolvers<void>();
    workerDisconnected = false;
    holdWorkerStream = true;
    workerGate = Promise.resolve();
    const response = await postStream();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const next = reader.read();
    await setImmediate();
    expect(workerDisconnected).toBe(false);

    await reader.cancel();
    holdWorkerStream = false;
    await expect(Promise.race([
      workerStreamClosed.promise.then(() => true),
      delay(2_000).then(() => false),
    ])).resolves.toBe(true);
    expect(workerDisconnected).toBe(true);
    expect((await next).done).toBe(true);
  });
});
