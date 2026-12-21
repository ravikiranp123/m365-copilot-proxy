import { envFlag } from "@m365-copilot/core";

/**
 * The client's session identity: keep two coding-agent sessions that open with
 * the same prompt (and tools) in their own M365 conversations, not one thread.
 * main keys on prompt_cache_key ?? user (body); this also reads the HTTP session
 * headers pi sends when compat.sendSessionAffinityHeaders is set. A header wins
 * over the body. M365_CLIENT_SESSION_HEADERS=0 falls back to body-only identity.
 */

/** The session-affinity headers, first-non-empty-wins order. */
export const SESSION_HEADER_ORDER = [
  "x-session-affinity",
  "session_id",
  "session-id",
  "x-session-id",
  "x-conversation-id",
] as const;

/** Longest session key kept; a whole-prompt id can't blow the key up. */
export const SESSION_KEY_MAX_LENGTH = 256;

/** Either a Web Headers or a Node IncomingHttpHeaders-shaped object. */
export type HeadersLike = Headers | Record<string, string | string[] | undefined>;

/** The body fields read for identity, when no header carries one. */
export interface IdentityBody {
  prompt_cache_key?: string | null;
  user?: string | null;
}

/** Where the key came from, for the debug log: header:<name>,
 *  body:prompt_cache_key, body:user, or none. */
export type SessionKeySource = string;

export interface ClientSessionIdentity {
  key: string | undefined;
  source: SessionKeySource;
}

function headerValue(headers: HeadersLike, name: string): string | undefined {
  const raw =
    headers instanceof Headers
      ? headers.get(name) ?? undefined
      : headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function cap(value: string, source: SessionKeySource): ClientSessionIdentity {
  const key = value.length > SESSION_KEY_MAX_LENGTH ? value.slice(0, SESSION_KEY_MAX_LENGTH) : value;
  return { key, source };
}

/**
 * The session key and where it came from: a session-affinity header (first
 * non-empty in SESSION_HEADER_ORDER), else the body's prompt_cache_key, else
 * user. A lone x-client-request-id is a per-request id, so it is ignored (it is
 * a session id only when it echoes one of the headers above, which already won).
 * Trimmed and length-capped. With M365_CLIENT_SESSION_HEADERS off, headers are
 * skipped and only the body is read.
 */
export function clientSessionIdentity(
  headers: HeadersLike,
  body?: IdentityBody,
  env: Record<string, string | undefined> = process.env,
): ClientSessionIdentity {
  if (envFlag("M365_CLIENT_SESSION_HEADERS", true, env)) {
    for (const name of SESSION_HEADER_ORDER) {
      const value = headerValue(headers, name);
      if (value) return cap(value, "header:" + name);
    }
  }
  const promptCacheKey = body?.prompt_cache_key?.trim();
  if (promptCacheKey) return cap(promptCacheKey, "body:prompt_cache_key");
  const user = body?.user?.trim();
  if (user) return cap(user, "body:user");
  return { key: undefined, source: "none" };
}

/** The session key, or undefined when neither a header nor the body carries one. */
export function clientSessionKey(
  headers: HeadersLike,
  body?: IdentityBody,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return clientSessionIdentity(headers, body, env).key;
}
