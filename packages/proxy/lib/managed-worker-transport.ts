
export const MANAGED_THREAD_ID_HEADER = "x-m365-thread-id";

export const MANAGED_WORKER_HEADERS = {
  profile: "x-m365-internal-profile",
  threadId: "x-m365-internal-thread-id",
  sessionId: "x-m365-internal-session-id",
  conversationId: "x-m365-internal-conversation-id",
} as const;

export interface ForwardToManagedWorkerOptions {
  /** The worker profile selected by trusted gateway routing. */
  profile: string;
  /** The worker's configured loopback port. */
  port: number;
  /** Already serialized request body; public headers are intentionally not accepted. */
  body: string;
  /** Trusted stable client thread identity, when available. */
  threadId?: string;
  /** Exact worker-prepared StreamHub identity for a managed dispatch. */
  managedThread?: { sessionId: string; conversationId: string };
  signal?: AbortSignal;
}

export interface ManagedWorkerExpectation {
  /** This process's configured profile identity. */
  profile: string;
}

export type ManagedWorkerEnvelopeResult =
  | {
      ok: true;
      profile: string;
      threadId?: string;
      sessionId?: string;
      conversationId?: string;
    }
  | { ok: false; response: Response };

const PROFILE_NAME = /^[A-Za-z0-9._-]+$/;
const MAX_ID_LENGTH = 256;

function assertProfile(profile: string): void {
  if (typeof profile !== "string" || !PROFILE_NAME.test(profile) || profile.trim() !== profile) {
    throw new TypeError("Managed worker profile must contain only letters, digits, dot, dash, or underscore");
  }
}

function validIdentity(value: string | null): value is string {
  return value !== null &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value.trim() === value &&
    !value.includes(",") &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function rejected(status: number, code: string, message: string): ManagedWorkerEnvelopeResult {
  return {
    ok: false,
    response: new Response(JSON.stringify({ error: { type: "invalid_request_error", code, message } }), {
      status,
      headers: { "content-type": "application/json" },
    }),
  };
}

/**
 * Forward a serialized request to one configured loopback worker. The result of
 * fetch is returned directly so its stream, status, and headers remain intact.
 */
export async function forwardToManagedWorker(options: ForwardToManagedWorkerOptions, beforeSend?: () => void): Promise<Response> {
  assertProfile(options.profile);
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError(`Managed worker port is invalid: ${String(options.port)}`);
  }
  if (options.threadId !== undefined && !validIdentity(options.threadId)) {
    throw new TypeError("Managed worker thread ID is malformed");
  }
  if (options.managedThread && (
    !validIdentity(options.managedThread.sessionId) ||
    !validIdentity(options.managedThread.conversationId)
  )) {
    throw new TypeError("Managed worker session descriptor is malformed");
  }

  const headers = new Headers({
    "content-type": "application/json",
    [MANAGED_WORKER_HEADERS.profile]: options.profile,
  });
  if (options.threadId !== undefined) headers.set(MANAGED_WORKER_HEADERS.threadId, options.threadId);
  if (options.managedThread) {
    headers.set(MANAGED_WORKER_HEADERS.sessionId, options.managedThread.sessionId);
    headers.set(MANAGED_WORKER_HEADERS.conversationId, options.managedThread.conversationId);
  }

  options.signal?.throwIfAborted();
  beforeSend?.();
  return fetch(`http://127.0.0.1:${options.port}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: options.body,
    signal: options.signal,
    redirect: "error",
  });
}

export interface PrepareManagedThreadOptions {
  profile: string;
  port: number;
  threadId: string;
  model: string;
  signal?: AbortSignal;
}

/** Prepare an exact worker-local thread without dispatching an upstream turn. */
export async function prepareManagedThreadAtWorker(options: PrepareManagedThreadOptions): Promise<Response> {
  assertProfile(options.profile);
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError(`Managed worker port is invalid: ${String(options.port)}`);
  }
  if (!validIdentity(options.threadId) || !validIdentity(options.model)) {
    throw new TypeError("Managed worker prepare identity or model is malformed");
  }
  const headers = new Headers({
    "content-type": "application/json",
    [MANAGED_WORKER_HEADERS.profile]: options.profile,
    [MANAGED_WORKER_HEADERS.threadId]: options.threadId,
  });
  return fetch(`http://127.0.0.1:${options.port}/_internal/prepare`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: options.model }),
    signal: options.signal,
    redirect: "error",
  });
}

/** Validate the profile and identity envelope before a loopback worker serves it. */
export function verifyManagedWorkerRequest(
  request: Pick<Request, "headers">,
  expected: ManagedWorkerExpectation,
): ManagedWorkerEnvelopeResult {
  assertProfile(expected.profile);
  const profile = request.headers.get(MANAGED_WORKER_HEADERS.profile);
  const threadId = request.headers.get(MANAGED_WORKER_HEADERS.threadId);
  const sessionId = request.headers.get(MANAGED_WORKER_HEADERS.sessionId);
  const conversationId = request.headers.get(MANAGED_WORKER_HEADERS.conversationId);
  if (!profile || !PROFILE_NAME.test(profile) ||
      (threadId !== null && !validIdentity(threadId)) ||
      (sessionId !== null && !validIdentity(sessionId)) ||
      (conversationId !== null && !validIdentity(conversationId)) ||
      ((sessionId === null) !== (conversationId === null))) {
    return rejected(400, "invalid_worker_envelope", "Managed worker request envelope is malformed.");
  }
  if (profile !== expected.profile) {
    return rejected(403, "worker_profile_mismatch", "Managed worker destination does not match this profile.");
  }
  return {
    ok: true,
    profile,
    ...(threadId !== null ? { threadId } : {}),
    ...(sessionId !== null ? { sessionId } : {}),
    ...(conversationId !== null ? { conversationId } : {}),
  };
}
