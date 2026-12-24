/**
 * Access control for the native-MCP callback endpoint, split out of access.ts so
 * the upstream file keeps a single hook (`checkMcpAccessForPath`).
 *
 * Microsoft's orchestrator posts tool callbacks to `/mcp` with no proxy-key
 * header, so the key travels in the path (`/<key>/mcp`); the bare `/mcp` is for
 * the keyless setup. Anything malformed is refused.
 */

import { createLogger } from "@m365-copilot/core";
import { sameKey, type AccessDecision } from "./access.js";

const log = createLogger("mcp");

/** How a request path relates to the MCP callback endpoint. */
export type McpPathKind = "bare" | "keyed" | "invalid" | "none";

/**
 * Classify a request path for the MCP callback endpoint.
 *
 * - `bare`: exactly `/mcp`.
 * - `keyed`: `/<segment>/mcp`, one clean path segment then `/mcp`; `key` is that
 *   raw (still-url-encoded) segment, compared against `encodeURIComponent(key)`.
 * - `invalid`: anything else that still reaches for `/mcp` — an extra segment, a
 *   trailing slash, a double slash, or an encoded separator smuggled into the
 *   segment (`%2F`, `%5C`). These are alias attempts and are refused.
 * - `none`: an unrelated path.
 */
export function classifyMcpPath(pathname: string): { kind: McpPathKind; key?: string } {
  if (pathname === "/mcp") return { kind: "bare" };
  // A clean `/<segment>/mcp`: the segment may hold a url-encoded separator of its
  // own (a key containing `/` or `\`), which the exact `encodeURIComponent(key)`
  // compare below handles — so it is keyed, not an alias.
  const keyed = /^\/([^/]+)\/mcp$/.exec(pathname);
  if (keyed) return { kind: "keyed", key: keyed[1] };
  // An encoded separator standing in for the real `/mcp` slash is an alias.
  if (/(^|\/)mcp(\/|$)/.test(pathname) || /%(2f|5c)mcp$/i.test(pathname)) return { kind: "invalid" };
  return { kind: "none" };
}

/**
 * The access decision for an MCP path, or `null` when the path is not an MCP
 * callback at all (so `checkAccess` falls through to its normal key check). The
 * path itself authenticates: `/<key>/mcp` on an exact url-encoded match, bare
 * `/mcp` only when no key is configured.
 */
export function checkMcpAccessForPath(pathname: string, proxyKey: string | undefined): AccessDecision | null {
  const mcp = classifyMcpPath(pathname);
  if (mcp.kind === "none") return null;
  const deny = (why: string): AccessDecision => {
    // A callback refused here never reaches the tools handler; say so, without the key.
    log.info(`/mcp callback rejected before the tools handler: ${why} (path kind ${mcp.kind})`);
    return { kind: "deny", status: 401, message: "Missing or wrong MCP key." };
  };
  if (mcp.kind === "invalid") return deny("not a clean MCP path");
  if (mcp.kind === "bare") return proxyKey ? deny("bare /mcp while a proxy key is set") : { kind: "allow" };
  // keyed
  if (!proxyKey || !mcp.key) return deny("keyed path without a configured proxy key");
  return sameKey(mcp.key, encodeURIComponent(proxyKey)) ? { kind: "allow" } : deny("wrong key in the path");
}
