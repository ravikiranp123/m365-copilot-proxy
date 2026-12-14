import { createServer, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  MANAGED_THREAD_ID_HEADER,
  MANAGED_WORKER_HEADERS,
  forwardToManagedWorker,
  prepareManagedThreadAtWorker,
  verifyManagedWorkerRequest,
} from "./managed-worker-transport.js";

const PROFILE = "premium";
const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port");
  return address.port;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    const closed = once(server, "close");
    server.closeAllConnections();
    server.close();
    await closed;
  }));
});

function workerRequest(overrides: Record<string, string> = {}): Request {
  const headers = new Headers({
    [MANAGED_WORKER_HEADERS.profile]: PROFILE,
    ...overrides,
  });
  return new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers });
}

describe("forwardToManagedWorker", () => {
  it("sends only trusted internal headers to the configured loopback worker and returns its response intact", async () => {
    let observedHeaders: Record<string, string | string[] | undefined> | undefined;
    let observedBody = "";
    const port = await listen((req, res) => {
      observedHeaders = req.headers;
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { observedBody += chunk; });
      req.on("end", () => {
        res.writeHead(206, {
          "content-type": "text/event-stream",
          "x-worker-result": "streamed",
          "connection": "close",
        });
        res.write("data: first\n\n");
        res.end("data: last\n\n");
      });
    });

    const response = await forwardToManagedWorker({
      profile: PROFILE,
      port,
      body: '{"model":"gpt-5.5"}',
      threadId: "thread-9",
      // Runtime input from a public request must not become outbound headers.
      headers: {
        authorization: "Bearer caller-credential",
        "x-api-key": "public-api-key",
        [MANAGED_WORKER_HEADERS.profile]: "spoofed",
      },
    } as Parameters<typeof forwardToManagedWorker>[0] & { headers: Record<string, string> });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-worker-result")).toBe("streamed");
    expect(await response.text()).toBe("data: first\n\ndata: last\n\n");
    expect(observedBody).toBe('{"model":"gpt-5.5"}');
    expect(observedHeaders?.[MANAGED_WORKER_HEADERS.profile]).toBe(PROFILE);
    expect(observedHeaders?.["x-m365-internal-token"]).toBeUndefined();
    expect(observedHeaders?.["x-m365-internal-caller-id"]).toBeUndefined();
    expect(observedHeaders?.[MANAGED_WORKER_HEADERS.threadId]).toBe("thread-9");
    expect(observedHeaders?.authorization).toBeUndefined();
    expect(observedHeaders?.["x-api-key"]).toBeUndefined();
  });

  it("rejects spoofed destinations at the local worker boundary", async () => {
    const port = await listen((req, res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(","));
      }
      const verified = verifyManagedWorkerRequest(
        new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers }),
        { profile: PROFILE },
      );
      res.writeHead(verified.ok === false ? verified.response.status : 204);
      res.end();
    });

    const spoofedDestination = await forwardToManagedWorker({
      profile: "other-profile",
      port,
      body: "{}",
    });
    expect(spoofedDestination.status).toBe(403);
  });

  it("prepares a worker-local caller thread with its exact identity", async () => {
    let observed: { url: string; headers: Headers; body: string } | undefined;
    const port = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        observed = {
          url: req.url ?? "",
          headers: new Headers(req.headers as Record<string, string>),
          body: Buffer.concat(chunks).toString("utf8"),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ threadId: "thread-1", sessionId: "worker-session", conversationId: "worker-conversation" }));
      });
    });
    const response = await prepareManagedThreadAtWorker({
      profile: PROFILE,
      port,
      threadId: "thread-1",
      model: "gpt-5.5",
    });
    expect(response.status).toBe(200);
    expect(observed?.url).toBe("/_internal/prepare");
    expect(observed?.headers.get(MANAGED_WORKER_HEADERS.profile)).toBe(PROFILE);
    expect(observed?.headers.has("x-m365-internal-token")).toBe(false);
    expect(observed?.headers.has("x-m365-internal-caller-id")).toBe(false);
    expect(observed?.headers.get(MANAGED_WORKER_HEADERS.threadId)).toBe("thread-1");
    expect(JSON.parse(observed?.body ?? "{}")).toEqual({ model: "gpt-5.5" });
  });

  it("rejects redirects instead of following them", async () => {
    let targetReached = false;
    const targetPort = await listen((_req, res) => {
      targetReached = true;
      res.end("followed");
    });
    const redirectPort = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/redirect-target` });
      res.end();
    });

    await expect(forwardToManagedWorker({
      profile: PROFILE,
      port: redirectPort,
      body: "{}",
    })).rejects.toThrow();
    expect(targetReached).toBe(false);
  });

  it("aborts the worker fetch when the caller signal aborts", async () => {
    const requestStarted = Promise.withResolvers<void>();
    const port = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: pending\n\n");
      requestStarted.resolve();
    });
    const controller = new AbortController();
    const pending = forwardToManagedWorker({
      profile: PROFILE,
      port,
      body: "{}",
      signal: controller.signal,
    });
    const response = await pending;
    await requestStarted.promise;
    controller.abort();

    await expect(response.text()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("forwards the exact prepared session descriptor on dispatch", async () => {
    let observed: Headers | undefined;
    const port = await listen((req, res) => {
      observed = new Headers(req.headers as Record<string, string>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await forwardToManagedWorker({
      profile: PROFILE,
      port,
      body: "{}",
      threadId: "thread-1",
      managedThread: { sessionId: "prepared-session", conversationId: "prepared-conversation" },
    });
    expect(observed?.has("x-m365-internal-caller-id")).toBe(false);
    expect(observed?.get(MANAGED_WORKER_HEADERS.threadId)).toBe("thread-1");
    expect(observed?.get(MANAGED_WORKER_HEADERS.sessionId)).toBe("prepared-session");
    expect(observed?.get(MANAGED_WORKER_HEADERS.conversationId)).toBe("prepared-conversation");
  });
  it("rejects invalid ports and profile names before making a request", async () => {
    await expect(forwardToManagedWorker({
      profile: "../premium",
      port: 4142,
      body: "{}",
    })).rejects.toThrow(/profile/i);
    await expect(forwardToManagedWorker({
      profile: PROFILE,
      port: 65536,
      body: "{}",
    })).rejects.toThrow(/port/i);
  });
});

describe("verifyManagedWorkerRequest", () => {
  it("accepts an envelope only for the expected worker and returns validated identities", () => {
    const result = verifyManagedWorkerRequest(
      workerRequest({
        [MANAGED_WORKER_HEADERS.threadId]: "thread-9",
      }),
      { profile: PROFILE },
    );

    expect(result).toEqual({ ok: true, profile: PROFILE, threadId: "thread-9" });
  });

  it("rejects a spoofed destination", () => {
    const wrongDestination = verifyManagedWorkerRequest(
      workerRequest({ [MANAGED_WORKER_HEADERS.profile]: "other" }),
      { profile: PROFILE },
    );
    expect(wrongDestination).toMatchObject({ ok: false, response: { status: 403 } });
  });

  it.each([
    [MANAGED_WORKER_HEADERS.profile, "bad/profile"],
    [MANAGED_WORKER_HEADERS.threadId, "thread,spoof"],
  ])("rejects malformed internal field %s", (name, value) => {
    const result = verifyManagedWorkerRequest(
      workerRequest({ [name]: value }),
      { profile: PROFILE },
    );
    expect(result).toMatchObject({ ok: false, response: { status: 400 } });
  });

  it("validates the exact prepared session descriptor pair", () => {
    const complete = workerRequest({
      [MANAGED_WORKER_HEADERS.threadId]: "thread-9",
      [MANAGED_WORKER_HEADERS.sessionId]: "session-1",
      [MANAGED_WORKER_HEADERS.conversationId]: "conversation-1",
    });
    expect(verifyManagedWorkerRequest(complete, { profile: PROFILE })).toEqual({
      ok: true, profile: PROFILE, threadId: "thread-9",
      sessionId: "session-1", conversationId: "conversation-1",
    });
    const incomplete = workerRequest({ [MANAGED_WORKER_HEADERS.sessionId]: "session-1" });
    expect(verifyManagedWorkerRequest(incomplete, { profile: PROFILE })).toMatchObject({
      ok: false, response: { status: 400 },
    });
  });

  it("allows omitted optional thread IDs", () => {
    expect(verifyManagedWorkerRequest(workerRequest(), { profile: PROFILE })).toEqual({
      ok: true,
      profile: PROFILE,
    });
  });
});
