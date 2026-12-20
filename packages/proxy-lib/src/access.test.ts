import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAccess, configuredProxyKey, corsHeaders, corsPolicy, type AccessRequest } from "./access.js";
import { createApp } from "./index.js";

const dirs: string[] = [];
function keyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "proxy-key-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const req = (over: Partial<AccessRequest> = {}): AccessRequest => ({
  method: "POST",
  pathname: "/v1/chat/completions",
  origin: null,
  authorization: null,
  apiKey: null,
  ...over,
});

describe("corsPolicy", () => {
  it("is closed by default", () => {
    expect(corsPolicy(undefined)).toEqual({ kind: "none" });
    expect(corsPolicy(" , ")).toEqual({ kind: "none" });
  });
  it("reads * and lists, ignoring trailing slashes", () => {
    expect(corsPolicy("*")).toEqual({ kind: "any" });
    const p = corsPolicy("http://localhost:3000/, https://app.example");
    expect(p.kind === "list" && [...p.origins]).toEqual(["http://localhost:3000", "https://app.example"]);
  });
});

describe("corsHeaders", () => {
  it("sends none by default or without an Origin", () => {
    expect(corsHeaders(corsPolicy(undefined), "https://evil.example")).toEqual({});
    expect(corsHeaders(corsPolicy("*"), null)).toEqual({});
  });
  it("echoes a listed origin and varies on it", () => {
    const h = corsHeaders(corsPolicy("https://app.example"), "https://app.example");
    expect(h["Access-Control-Allow-Origin"]).toBe("https://app.example");
    expect(h.Vary).toBe("Origin");
    expect(corsHeaders(corsPolicy("https://app.example"), "https://other.example")).toEqual({});
  });
  it("keeps the old wildcard behaviour with *", () => {
    expect(corsHeaders(corsPolicy("*"), "https://x.example")["Access-Control-Allow-Origin"]).toBe("*");
  });
});

describe("checkAccess", () => {
  it("lets CLI clients (no Origin) through with no key configured", () => {
    expect(checkAccess(req(), corsPolicy(undefined), undefined)).toEqual({ kind: "allow" });
  });
  it("refuses a browser Origin by default, including a DNS-rebound localhost one", () => {
    for (const origin of ["https://evil.example", "http://rebind.example:4141"]) {
      const d = checkAccess(req({ origin }), corsPolicy(undefined), undefined);
      expect(d).toMatchObject({ kind: "deny", status: 403 });
    }
  });
  it("allows a listed Origin", () => {
    expect(checkAccess(req({ origin: "https://app.example" }), corsPolicy("https://app.example"), undefined))
      .toEqual({ kind: "allow" });
  });
  it("requires the key when M365_PROXY_KEY is set", () => {
    const p = corsPolicy(undefined);
    expect(checkAccess(req(), p, "s3cret")).toMatchObject({ kind: "deny", status: 401 });
    expect(checkAccess(req({ authorization: "Bearer wrong" }), p, "s3cret")).toMatchObject({ status: 401 });
    expect(checkAccess(req({ authorization: "Bearer s3cret" }), p, "s3cret")).toEqual({ kind: "allow" });
    expect(checkAccess(req({ apiKey: "s3cret" }), p, "s3cret")).toEqual({ kind: "allow" });
  });
  it("leaves /health and preflights open even with a key", () => {
    const p = corsPolicy(undefined);
    expect(checkAccess(req({ method: "GET", pathname: "/health" }), p, "k")).toEqual({ kind: "allow" });
    expect(checkAccess(req({ method: "OPTIONS" }), p, "k")).toEqual({ kind: "allow" });
  });
  it.each(["GET", "POST", "DELETE", "OPTIONS"])("requires the exact shared MCP path for %s, never a header bypass", (method) => {
    vi.stubEnv("M365_NATIVE_MCP_AGENT_ID", "installed-agent");
    const p = corsPolicy(undefined);
    expect(checkAccess(req({ method, pathname: "/s3cret/mcp" }), p, "s3cret")).toEqual({ kind: "allow" });
    for (const pathname of ["/mcp", "/wrong/mcp", "/mcp?key=s3cret"]) {
      expect(checkAccess(req({ method, pathname, authorization: "Bearer s3cret", apiKey: "s3cret" }), p, "s3cret"))
        .toMatchObject({ kind: "deny", status: 401 });
    }
  });
  it.each([
    "/s3cret%2fmcp", "/s3cret%2Fmcp", "/s3cret%5cmcp", "/s3cret%252fmcp",
    "/s3cret/mcp/extra", "/extra/s3cret/mcp", "//s3cret/mcp", "/s3cret/mcp/",
    "/s3cret/%6dcp", "/s3cret%2f/mcp", "/s3cret%5c/mcp", "/%ZZ/mcp",
    "/mcp/extra", "/s3cret/mcp%2fextra",
  ])("rejects malformed MCP path %s even with the API key", (pathname) => {
    const decision = checkAccess(req({ pathname, authorization: "Bearer s3cret" }), corsPolicy(undefined), "s3cret");
    expect(decision).toMatchObject({ kind: "deny", status: 401 });
    expect(JSON.stringify(decision)).not.toContain("s3cret");
  });
  it("does not use a URL key to authorize API endpoints", () => {
    expect(checkAccess(req({ pathname: "/s3cret/v1/models", method: "GET" }), corsPolicy(undefined), "s3cret"))
      .toMatchObject({ kind: "deny", status: 401 });
  });
  it("checks the Origin before the key", () => {
    const d = checkAccess(req({ origin: "https://evil.example", authorization: "Bearer k" }), corsPolicy(undefined), "k");
    expect(d).toMatchObject({ kind: "deny", status: 403 });
  });
});

describe("configuredProxyKey", () => {
  it("uses the configured key file for both endpoints even with an inherited direct key", () => {
    const dir = keyDir();
    const file = join(dir, "key");
    writeFileSync(file, "from-file\n");
    expect(configuredProxyKey({})).toBeUndefined();
    expect(configuredProxyKey({ M365_PROXY_KEY: "direct", M365_PROXY_KEY_FILE: file })).toBe("from-file");
    expect(configuredProxyKey({ M365_PROXY_KEY_FILE: file })).toBe("from-file");
  });
  it("fails closed on a missing or empty key file", () => {
    const dir = keyDir();
    const empty = join(dir, "empty");
    writeFileSync(empty, "  \n");
    expect(() => configuredProxyKey({ M365_PROXY_KEY_FILE: join(dir, "nope") })).toThrow("M365_PROXY_KEY_FILE could not be read");
    expect(() => configuredProxyKey({ M365_PROXY_KEY_FILE: empty })).toThrow(/empty/);
  });
});

describe("createApp shared-key ingress", () => {
  function configureKey(): string {
    const file = join(keyDir(), "key");
    writeFileSync(file, "shared-key\n");
    vi.stubEnv("M365_PROXY_KEY_FILE", file);
    vi.stubEnv("M365_PROXY_KEY", "different-inherited-key");
    vi.stubEnv("M365_CORS_ORIGIN", "");
    return file;
  }
  it("uses the same file key for API Bearer and native MCP paths", async () => {
    configureKey();
    const app = createApp();
    const api = await app.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST", headers: { authorization: "Bearer shared-key" }, body: "{}",
    }));
    expect(api.status).toBe(400);
    const response = await app.fetch(new Request("http://localhost/shared-key/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json,text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "Microsoft 365 Copilot", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      } } }),
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("supportedVersions");
    expect((await app.fetch(new Request("http://localhost/v1/models"))).status).toBe(401);
  });
  it.each(["/mcp", "/wrong/mcp", "/shared-key%2fmcp", "/shared-key/mcp/extra"])(
    "denies %s before parsing MCP requests", async (path) => {
      configureKey();
      const response = await createApp().fetch(new Request(`http://localhost${path}`, {
        method: "POST", headers: { authorization: "Bearer shared-key" }, body: "not-json",
      }));
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain("shared-key");
    },
  );
  it.each(["GET", "DELETE", "OPTIONS"])("authenticates MCP %s before method handling", async (method) => {
    configureKey();
    const app = createApp();
    expect((await app.fetch(new Request("http://localhost/mcp", { method }))).status).toBe(401);
    expect((await app.fetch(new Request("http://localhost/wrong/mcp", { method }))).status).toBe(401);
    expect((await app.fetch(new Request("http://localhost/shared-key/mcp", { method }))).status)
      .toBe(method === "OPTIONS" ? 204 : 405);
  });
  it.each(["missing", "empty"])("fails Nitro's shared module import with a %s configured file", async (kind) => {
    const file = join(keyDir(), kind);
    if (kind === "empty") writeFileSync(file, " \n");
    vi.stubEnv("M365_PROXY_KEY", "would-otherwise-bypass-file");
    vi.stubEnv("M365_PROXY_KEY_FILE", file);
    vi.resetModules();
    // Nitro loads this shared module at boot, not after the first HTTP request.
    await expect(import("./access.js")).rejects.toThrow(/M365_PROXY_KEY_FILE/);
  });
  it.each(["missing", "empty"])("fails app startup with a %s configured file", (kind) => {
    const file = join(keyDir(), kind);
    if (kind === "empty") writeFileSync(file, " \n");
    vi.stubEnv("M365_PROXY_KEY", "");
    vi.stubEnv("M365_PROXY_KEY_FILE", file);
    expect(() => createApp()).toThrow(/M365_PROXY_KEY_FILE/);
  });
});
