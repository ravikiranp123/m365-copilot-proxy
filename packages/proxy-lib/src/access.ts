// Who may use the proxy. Anything that reaches the port spends the signed-in
// M365 account, so the defaults are closed (#93):
//   - no CORS headers unless M365_CORS_ORIGIN names the allowed origins;
//   - a request carrying an Origin that isn't allowed is refused outright. A
//     browser attaches Origin to every cross-origin POST, so this stops a web
//     page (or a DNS-rebound one, whose Origin is its own host) from driving
//     the proxy even with a "simple" request CORS never preflights. CLI
//     clients (pi, openclaw, curl) send no Origin and are unaffected;
//   - one shared key (M365_PROXY_KEY_FILE, else M365_PROXY_KEY) protects API
//     headers and the exact /<key>/mcp path. A header never opens bare /mcp.
//     Only /health and non-MCP preflights are exempt.

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

let fileKey: { path: string; key: string | undefined } | null = null;

/** A configured file is authoritative, including over an inherited direct key.
 * Fail closed without exposing filesystem paths or credentials in startup errors. */
export function configuredProxyKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.M365_PROXY_KEY_FILE?.trim();
  if (!path) return env.M365_PROXY_KEY?.trim() || undefined;
  if (fileKey?.path !== path) {
    let key: string;
    try {
      key = readFileSync(path, "utf8").trim();
    } catch {
      throw new Error("M365_PROXY_KEY_FILE could not be read");
    }
    fileKey = { path, key: key || undefined };
  }
  if (!fileKey.key) throw new Error("M365_PROXY_KEY_FILE is empty");
  return fileKey.key;
}

// Nitro imports this shared module during startup, before accepting requests.
configuredProxyKey();

/** Classify the raw pathname, never decoded route parameters. Only a canonical
 * single credential segment is routable; separator and extra-segment aliases
 * must not fall back to header authentication. */
export function classifyMcpPath(pathname: string): "bare" | "keyed" | "invalid" | "none" {
  if (pathname === "/mcp") return "bare";
  const match = /^\/([^/]+)\/mcp$/.exec(pathname);
  if (match) {
    try {
      const key = decodeURIComponent(match[1]);
      if (key === "." || key === ".." || /[\/\\\x00-\x20\x7f]/.test(key) || /%(?:2f|5c)/i.test(key) ||
          encodeURIComponent(key) !== match[1]) return "invalid";
      return "keyed";
    } catch {
      return "invalid";
    }
  }
  let decoded = pathname;
  for (let i = 0; i < 2; i++) {
    if (decoded.includes("mcp")) return "invalid";
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return "none";
    }
  }
  return decoded.includes("mcp") ? "invalid" : "none";
}

export type CorsPolicy =
  | { kind: "none" }
  | { kind: "any" }
  | { kind: "list"; origins: ReadonlySet<string> };

export function corsPolicy(raw: string | undefined = process.env.M365_CORS_ORIGIN): CorsPolicy {
  const entries = (raw ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  if (entries.length === 0) return { kind: "none" };
  if (entries.includes("*")) return { kind: "any" };
  return { kind: "list", origins: new Set(entries) };
}

function originAllowed(policy: CorsPolicy, origin: string): boolean {
  switch (policy.kind) {
    case "none": return false;
    case "any": return true;
    case "list": return policy.origins.has(origin);
  }
}

/** The CORS headers for a request from `origin` (null when it sent none). */
export function corsHeaders(policy: CorsPolicy, origin: string | null): Record<string, string> {
  if (origin === null || !originAllowed(policy, origin)) return {};
  return {
    "Access-Control-Allow-Origin": policy.kind === "any" ? "*" : origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key",
    ...(policy.kind === "list" ? { Vary: "Origin" } : {}),
  };
}

export interface AccessRequest {
  method: string;
  pathname: string;
  origin: string | null;
  authorization: string | null;
  apiKey: string | null;
}

export type AccessDecision =
  | { kind: "allow" }
  | { kind: "deny"; status: 401 | 403; message: string };

function sameKey(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkAccess(
  req: AccessRequest,
  policy: CorsPolicy = corsPolicy(),
  proxyKey: string | undefined = configuredProxyKey(),
): AccessDecision {
  if (req.origin !== null && !originAllowed(policy, req.origin)) {
    return {
      kind: "deny",
      status: 403,
      message: "Origin is not allowed. Set M365_CORS_ORIGIN to allow browser clients.",
    };
  }
  const mcp = classifyMcpPath(req.pathname);
  const unauthorized: AccessDecision = { kind: "deny", status: 401, message: "Missing or wrong proxy key." };
  if (mcp === "invalid") return unauthorized;
  if (mcp !== "none") {
    if (!proxyKey) return { kind: "allow" };
    if (mcp === "keyed" && sameKey(req.pathname.slice(1, -4), encodeURIComponent(proxyKey))) return { kind: "allow" };
    return unauthorized;
  }
  if (!proxyKey || req.method === "OPTIONS" || req.pathname === "/health") return { kind: "allow" };
  const bearer = /^Bearer\s+(.+)$/i.exec(req.authorization ?? "")?.[1]?.trim();
  const given = bearer ?? req.apiKey?.trim();
  if (given && sameKey(given, proxyKey)) return { kind: "allow" };
  return unauthorized;
}
