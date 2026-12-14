// Reject unexpected browser origins, including DNS-rebound requests, even
// when a simple cross-origin request would not trigger a CORS preflight.
// CLI clients send no Origin and are unaffected.

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

let fileKey: { path: string; key: string } | undefined;

export function checkLegacyProxyKey(method: string, pathname: string, authorization: string | null, apiKey: string | null): AccessDecision {
  if (method === "OPTIONS" || pathname === "/health") return { kind: "allow" };
  let expected = process.env.M365_PROXY_KEY?.trim();
  const path = process.env.M365_PROXY_KEY_FILE?.trim();
  if (!expected && path) {
    if (fileKey?.path !== path) {
      const key = readFileSync(path, "utf8").trim();
      if (!key) throw new Error(`M365_PROXY_KEY_FILE (${path}) is empty`);
      fileKey = { path, key };
    }
    expected = fileKey.key;
  }
  if (!expected) return { kind: "allow" };
  const given = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]?.trim() ?? apiKey?.trim();
  if (given) {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) return { kind: "allow" };
  }
  return { kind: "deny", status: 401, message: "Missing or wrong API key (M365_PROXY_KEY)." };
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
export function corsHeaders(policy: CorsPolicy, origin: string | null, legacy = false): Record<string, string> {
  if (origin === null || !originAllowed(policy, origin)) return {};
  return {
    "Access-Control-Allow-Origin": policy.kind === "any" ? "*" : origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": legacy ? "Content-Type, Authorization, x-api-key" : "Content-Type, x-m365-thread-id",
    ...(policy.kind === "list" ? { Vary: "Origin" } : {}),
  };
}

export interface AccessRequest {
  origin: string | null;
}

export type AccessDecision =
  | { kind: "allow" }
  | { kind: "deny"; status: 401 | 403; message: string };

export function checkAccess(req: AccessRequest, policy: CorsPolicy = corsPolicy()): AccessDecision {
  if (req.origin !== null && !originAllowed(policy, req.origin)) {
    return {
      kind: "deny",
      status: 403,
      message: `Origin ${req.origin} is not allowed. Set M365_CORS_ORIGIN to allow browser clients.`,
    };
  }
  return { kind: "allow" };
}
