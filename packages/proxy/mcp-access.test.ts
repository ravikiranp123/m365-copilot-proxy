import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The cors middleware is the real access gate for every Nitro route, the MCP
// callback endpoints included. It reads the shared checkAccess rules, so these
// tests drive it with a fake h3 event to pin the /mcp decisions end to end.

interface FakeEvent {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  status?: number;
  responseHeaders: Record<string, string>;
}

function installH3(): void {
  const g = globalThis as Record<string, unknown>;
  g.defineEventHandler = (fn: unknown) => fn;
  g.getRequestHeader = (event: FakeEvent, name: string) => event.headers[name.toLowerCase()];
  g.getRequestURL = (event: FakeEvent) => new URL(event.url);
  g.setResponseHeader = (event: FakeEvent, k: string, v: string) => { event.responseHeaders[k] = v; };
  g.setResponseStatus = (event: FakeEvent, status: number) => { event.status = status; };
}

function event(over: Partial<FakeEvent> = {}): FakeEvent {
  return {
    method: "POST",
    url: "http://127.0.0.1:4141/mcp",
    headers: {},
    responseHeaders: {},
    ...over,
  };
}

describe("cors middleware for /mcp", () => {
  const prevKey = process.env.M365_PROXY_KEY;

  beforeEach(() => {
    installH3();
    delete process.env.M365_PROXY_KEY;
  });
  afterEach(() => {
    if (prevKey === undefined) delete process.env.M365_PROXY_KEY;
    else process.env.M365_PROXY_KEY = prevKey;
  });

  async function run(e: FakeEvent): Promise<unknown> {
    // Dynamic import: the middleware calls the Nitro-injected `defineEventHandler`
    // global at module load, so the fake h3 globals must be installed first.
    const { default: cors } = await import("./middleware/cors");
    return (cors as (ev: FakeEvent) => unknown)(e);
  }

  it("allows bare /mcp when no key is configured", async () => {
    const e = event();
    expect(await run(e)).toBeUndefined();
    expect(e.status).toBeUndefined();
  });

  it("denies bare /mcp once a key is configured", async () => {
    process.env.M365_PROXY_KEY = "s3cret";
    const e = event();
    const out = await run(e) as { error?: { message: string } };
    expect(e.status).toBe(401);
    expect(out.error?.message).toMatch(/MCP key/);
  });

  it("allows the keyed path on an exact url-encoded match and denies a wrong key", async () => {
    process.env.M365_PROXY_KEY = "s3cret";
    const ok = event({ url: "http://127.0.0.1:4141/s3cret/mcp" });
    expect(await run(ok)).toBeUndefined();
    expect(ok.status).toBeUndefined();

    const bad = event({ url: "http://127.0.0.1:4141/wrongXX/mcp" });
    await run(bad);
    expect(bad.status).toBe(401);
  });

  it("refuses alias shapes with 401", async () => {
    process.env.M365_PROXY_KEY = "s3cret";
    for (const url of [
      "http://127.0.0.1:4141/mcp/tools",
      "http://127.0.0.1:4141/a/b/mcp",
      "http://127.0.0.1:4141/s3cret%2Fmcp",
    ]) {
      const e = event({ url });
      await run(e);
      expect(e.status).toBe(401);
    }
  });
});
