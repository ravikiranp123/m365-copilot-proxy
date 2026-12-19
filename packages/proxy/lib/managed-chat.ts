import { createHash, randomUUID } from "node:crypto";
import { createLogger, getMessageContent } from "@m365-copilot/core";
import {
  ChatCompletionRequest,
  type ManagedThreadRecord,
  ManagedThreadOwnershipError,
  type ParsedChatCompletionRequest,
  classifyProfileResponse,
  isEphemeralSideChannel,
  loadProfileRegistry,
  type ManagedThreadOwnershipStore,
  type ProfileRegistry,
} from "@m365-copilot/proxy-lib";
import type { ManagedAutoPlacementLease } from "./managed-auto-placement.js";
import type { ManagedRuntime } from "./managed-runtime.js";
import { resolveFixedModelRoute } from "./route-target.js";
import {
  forwardToManagedWorker,
  prepareManagedThreadAtWorker,
} from "./managed-worker-transport.js";
import { managedThreadOwnership } from "./managed-thread-state.js";
import { managedProfileControls } from "./managed-profile-controls.js";
import { managedAutoPlacement } from "../server-profile-state.js";
import { rememberMcpOwner } from "./mcp-owner-cache.js";
import {
  managedUserPool,
  profileEvents,
  profileFailurePolicy,
  profileHealth,
  managedWorkerReadiness,
} from "../server-profile-state.js";

const MAX_THREAD_ID_LENGTH = 256;
const ERROR_BODY_LIMIT = 64 * 1024;
const log = createLogger("managed-chat");

type GatewayRuntime = Extract<ManagedRuntime, { role: "gateway" }>;
type Messages = ParsedChatCompletionRequest["messages"];

function transcriptDigest(messages: Messages, count = messages.length): string {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(messages[i])).update("\n");
  return hash.digest("hex");
}

function canHandoff(messages: Messages, checkpoint: ManagedThreadRecord["transcript"]): boolean {
  if (!checkpoint || messages.length < checkpoint.count + 2 || messages.at(-1)?.role !== "user" ||
      messages[checkpoint.count]?.role !== "assistant") return false;
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") {
      if (!message.tool_call_id || !pending.delete(message.tool_call_id)) return false;
    } else {
      if (pending.size) return false;
      for (const call of message.tool_calls ?? []) pending.add(call.id);
    }
  }
  return transcriptDigest(messages, checkpoint.count) === checkpoint.digest;
}

function rechargeWait(waitMs: number): Response {
  const response = jsonError(503, "managed_profile_recharging", "The owning account is recharging; retry this turn with the same thread and transcript.", "upstream_error");
  response.headers.set("Retry-After", String(Math.ceil(waitMs / 1000)));
  return response;
}

export interface ManagedChatObservation {
  requestId: string;
  startedAt: number;
  onFirstOutput(): void;
}

function jsonError(status: number, code: string, message: string, type = "invalid_request_error"): Response {
  return Response.json({ error: { type, code, message } }, { status });
}
function responseError(status: number, body: string, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has("content-type")) responseHeaders.set("content-type", "application/json");
  return new Response(body, { status, headers: responseHeaders });
}

function managedConflict(error: unknown): Response {
  if (error instanceof ManagedThreadOwnershipError) {
    if (error.code === "thread_unavailable") {
      return jsonError(503, "managed_thread_unavailable", "The owning managed thread is unavailable; it cannot be moved to another account.", "upstream_error");
    }
    if (error.code === "thread_closed") {
      return jsonError(409, "thread_closed", "The managed thread has been terminated.", "conflict_error");
    }
    if (error.code === "store_unavailable" || error.code === "store_locked" || error.code === "store_insecure" || error.code === "invalid_store") {
      return jsonError(500, "managed_thread_store_unavailable", "The durable managed thread store is unavailable.", "server_error");
    }
  }
  return jsonError(409, "managed_thread_conflict", "The managed thread conflicts with its existing owner or has another turn in flight.", "conflict_error");
}

function parseCompletion(response: Response, text: string): { errorType?: string; errorCode?: string; hasTools?: boolean } {
  const contentType = response.headers.get("content-type") ?? "";
  const data = contentType.includes("text/event-stream")
    ? [...text.matchAll(/^data:\s*(.+)$/gm)].map((match) => match[1]!).filter((value) => value !== "[DONE]").at(-1)
    : text;
  if (!data) return {};
  try {
    const parsed = JSON.parse(data) as {
      error?: { type?: unknown; code?: unknown };
      choices?: Array<{ finish_reason?: string; message?: { tool_calls?: unknown[] } }>;
    };
    return {
      hasTools: parsed.choices?.some(choice => choice.finish_reason === "tool_calls" || !!choice.message?.tool_calls?.length),
      ...(typeof parsed.error?.type === "string" ? { errorType: parsed.error.type } : {}),
      ...(typeof parsed.error?.code === "string" ? { errorCode: parsed.error.code } : {}),
    };
  } catch {
    return {};
  }
}

async function inspectBody(
  body: ReadableStream<Uint8Array>,
  response: Response,
  onFirstOutput: () => void,
  captureCheckpoint: boolean,
): Promise<{ errorType?: string; errorCode?: string; complete: boolean; safeCheckpoint: boolean }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const eventStream = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  let collected = "";
  let pendingLine = "";
  let sawDone = false;
  let complete = false;
  let hasTools = false;
  let streamError: { errorType?: string; errorCode: string } | undefined;
  let truncated = false;
  const inspectLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      sawDone = true;
      return;
    }
    if (!data) return;
    try {
      const payload = JSON.parse(data) as { error?: { type?: unknown; code?: unknown }; choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string }> };
      if (payload.error && !streamError) {
        streamError = {
          errorType: typeof payload.error.type === "string" ? payload.error.type : undefined,
          errorCode: typeof payload.error.code === "string" ? payload.error.code : "upstream_stream_error",
        };
      }
      for (const choice of payload.choices ?? []) {
        const delta = choice.delta;
        if (choice.finish_reason === "tool_calls" || delta?.tool_calls) hasTools = true;
        if (delta && Object.keys(delta).some((key) => key !== "role")) onFirstOutput();
      }
    } catch {
      // Terminal error events are parsed from the bounded tail after the stream ends.
    }
  };
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) {
        complete = true;
        const tail = decoder.decode();
        if (eventStream) {
          collected = (collected + tail).slice(-ERROR_BODY_LIMIT);
          pendingLine += tail;
          inspectLine(pendingLine.replace(/\r$/, ""));
        } else if (captureCheckpoint && !truncated) {
          collected += tail;
        }
        break;
      }
      const text = decoder.decode(part.value, { stream: true });
      if (eventStream) {
        collected = (collected + text).slice(-ERROR_BODY_LIMIT);
        const lines = (pendingLine + text).split("\n");
        pendingLine = lines.pop() ?? "";
        for (const line of lines) inspectLine(line.replace(/\r$/, ""));
      } else if (response.status >= 400 || captureCheckpoint) {
        const keep = Math.max(0, ERROR_BODY_LIMIT - collected.length);
        if (text.length > keep) truncated = true;
        if (keep) collected += text.slice(0, keep);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const parsed = streamError ?? parseCompletion(response, collected);
  return { ...parsed, complete: complete && (!eventStream || sawDone), safeCheckpoint: !truncated && !hasTools && !("hasTools" in parsed && parsed.hasTools) };
}

function markThreadUnavailable(store: ManagedThreadOwnershipStore, threadId: string): void {
  try {
    store.markUnavailable(threadId);
  } catch {
    // The durable store failure is already fail-closed; no alternate account is safe.
  }
}

function finishTurn(
  store: ManagedThreadOwnershipStore,
  response: Response,
  threadId: string,
  profile: string,
  observation: ManagedChatObservation,
  lease: ManagedAutoPlacementLease | undefined,
  result: { errorType?: string; errorCode?: string; complete: boolean },
  transcript?: ManagedThreadRecord["transcript"],
): void {
  if (!result.complete || response.status >= 500 || result.errorCode === "managed_thread_unavailable" || result.errorCode === "managed_thread_identity_conflict") {
    markThreadUnavailable(store, threadId);
    profileHealth.fail(profile, profileFailurePolicy.observation("transport"));
    profileEvents.record({ type: "request_failed", at: Date.now(), requestId: observation.requestId, failure: "transport" });
    lease?.release();
    return;
  }

  const modelQuota = result.errorCode === "priority_access_exhausted";
  const throttled = result.errorCode === "m365_throttled";
  const failure = classifyProfileResponse({
    status: throttled ? 429 : response.status,
    errorType: result.errorType,
    errorCode: result.errorCode,
    retryAfter: response.headers.get("retry-after"),
  });
  try {
    store.completeTurn(threadId, Date.now(), !failure && response.ok && !result.errorCode && !result.errorType ? transcript : undefined);
  } catch {
    markThreadUnavailable(store, threadId);
  }

  if (modelQuota) {
    // The worker caches this refusal by model budget; don't cool the whole profile.
    profileHealth.release(profile);
    profileEvents.record({ type: "request_failed", at: Date.now(), requestId: observation.requestId, failure: "quota_exhausted" });
  } else if (failure) {
    if (failure.failure === "rate_limited" && lease) {
      lease.observeThrottle(failure.retryAfterMs);
    } else {
      profileHealth.fail(profile, profileFailurePolicy.observation(failure.failure, failure.retryAfterMs));
    }
    profileEvents.record({ type: "request_failed", at: Date.now(), requestId: observation.requestId, failure: failure.failure });
  } else if (result.errorCode || result.errorType) {
    profileHealth.release(profile);
    profileEvents.record({ type: "request_failed", at: Date.now(), requestId: observation.requestId, failure: "transport" });
  } else if (response.ok) {
    profileHealth.succeed(profile);
    profileEvents.record({ type: "request_succeeded", at: Date.now(), requestId: observation.requestId });
  } else {
    profileHealth.release(profile);
  }
  lease?.release();
}

function scanMeaningfulOutput(text: string, onFirstOutput: () => void): void {
  for (const match of text.matchAll(/^data:\s*(.+)$/gm)) {
    const data = match[1]!;
    if (data === "[DONE]") continue;
    try {
      const payload = JSON.parse(data) as { choices?: Array<{ delta?: Record<string, unknown> }> };
      const delta = payload.choices?.[0]?.delta;
      if (delta && Object.keys(delta).some((key) => key !== "role")) onFirstOutput();
    } catch {
      // Non-JSON SSE lines do not count as output evidence.
    }
  }
}

async function observeResponse(
  upstream: Response,
  store: ManagedThreadOwnershipStore,
  threadId: string,
  profile: string,
  observation: ManagedChatObservation,
  lease: ManagedAutoPlacementLease | undefined,
  transcript: ManagedThreadRecord["transcript"],
): Promise<Response> {
  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) headers.set("Retry-After", retryAfter);
  headers.set("X-M365-Profile", profile);
  if (!upstream.body) {
    finishTurn(store, upstream, threadId, profile, observation, lease, { complete: true });
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers });
  }

  const [clientBody, inspectStream] = upstream.body.tee();
  const eventStream = (contentType ?? "").includes("text/event-stream");
  const inspection = inspectBody(inspectStream, upstream, observation.onFirstOutput, !!transcript).then((result) => {
    finishTurn(store, upstream, threadId, profile, observation, lease, result, result.safeCheckpoint ? transcript : undefined);
  }).catch(() => {
    markThreadUnavailable(store, threadId);
    profileHealth.fail(profile, profileFailurePolicy.observation("transport"));
    profileEvents.record({ type: "request_failed", at: Date.now(), requestId: observation.requestId, failure: "transport" });
    lease?.release();
  });

  // Non-streaming responses are terminal before being returned. Streaming responses are inspected concurrently so the client receives chunks without buffering.
  if (!eventStream) await inspection;
  return new Response(clientBody, { status: upstream.status, statusText: upstream.statusText, headers });
}

async function placeWithCsvPool(input: {
  registry: ProfileRegistry;
  model: string;
  excludingAccount?: string;
  signal?: AbortSignal;
}) {
  let currentRegistry = input.registry;
  const targetsOf = (reg: ProfileRegistry) =>
    Object.entries(reg.profiles).map(([name, config]) => ({ profile: name, port: config.port }));

  let placement = await managedAutoPlacement.placeNewThread({
    profiles: targetsOf(currentRegistry),
    model: input.model,
    ...(input.excludingAccount ? { excludingAccount: input.excludingAccount } : {}),
  });

  if (placement.kind === "none-eligible" && managedUserPool.enabled && !input.signal?.aborted) {
    const provisioned = await managedUserPool.ensureCapacity({ reason: "exhausted", signal: input.signal });
    if (provisioned) {
      try { currentRegistry = loadProfileRegistry(); } catch { /* keep current */ }
      placement = await managedAutoPlacement.placeNewThread({
        profiles: targetsOf(currentRegistry),
        model: input.model,
        ...(input.excludingAccount ? { excludingAccount: input.excludingAccount } : {}),
      });
    }
  } else if (placement.kind === "selected" && placement.needsWarmup && managedUserPool.enabled) {
    void managedUserPool.ensureCapacity({ reason: "warmup" });
  }

  return { placement, registry: currentRegistry };
}

function profileTarget(
  registry: ProfileRegistry,
  profile: string,
): { port: number } | undefined {
  const config = registry.profiles[profile];
  return config ? { port: config.port } : undefined;
}

interface FallbackConversationBinding {
  profile: string;
  sentMessageCount: number;
  lastReply: string | null;
  activeRequests: number;
  toolCallIds: Set<string>;
  lastAccessedAt: number;
}

const fallbackConversations = new Map<string, FallbackConversationBinding[]>();
const FALLBACK_TTL_MS = 24 * 3_600_000;

function fallbackReplyKey(message: Messages[number] | undefined): string | null {
  if (message?.role !== "assistant") return null;
  return message.tool_calls?.length
    ? message.tool_calls.map((c) => c.id).join(" ")
    : getMessageContent(message).trim();
}

function fallbackFingerprint(body: ParsedChatCompletionRequest): string {
  const firstUser = body.messages.find((m) => m.role === "user");
  const text = firstUser ? getMessageContent(firstUser) : "";
  const toolNames = [...new Set((body.tools ?? []).map((t) => t.function.name))].sort().join(",");
  const sessionKey = body.prompt_cache_key ?? body.user ?? "";
  return createHash("sha256")
    .update(`${sessionKey}\u0000${toolNames}\n${text}`)
    .digest("hex");
}

function lookupFallbackProfile(
  body: ParsedChatCompletionRequest,
  registry: ProfileRegistry,
): { fingerprint: string; existing?: FallbackConversationBinding } {
  const now = Date.now();
  for (const [key, list] of fallbackConversations) {
    const alive = list.filter((b) =>
      (b.activeRequests > 0 || now - b.lastAccessedAt <= FALLBACK_TTL_MS) && Object.hasOwn(registry.profiles, b.profile),
    );
    if (alive.length) fallbackConversations.set(key, alive);
    else fallbackConversations.delete(key);
  }
  const fingerprint = fallbackFingerprint(body);
  const bucket = fallbackConversations.get(fingerprint) ?? [];
  if (body.messages.at(-1)?.role === "tool") {
    const callIds: string[] = [];
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const message = body.messages[i]!;
      if (message.role !== "tool") break;
      if (!message.tool_call_id) return { fingerprint };
      callIds.push(message.tool_call_id);
    }
    const owners = bucket.filter((binding) => callIds.every((id) => binding.toolCallIds.has(id)));
    // Tool results must never be placed as fresh conversations, even if the
    // previous response has not finished or its inspection is still draining.
    const existing = owners.length === 1 ? owners[0] : undefined;
    if (existing) existing.lastAccessedAt = now;
    return { fingerprint, existing };
  }
  const candidates = bucket.filter((b) => b.activeRequests === 0 && body.messages.length > b.sentMessageCount);
  const matched = candidates.find((b) => b.lastReply !== null && b.lastReply === fallbackReplyKey(body.messages[b.sentMessageCount]))
    ?? (bucket.length === 1 ? candidates[0] : undefined);
  if (matched) matched.lastAccessedAt = now;
  return { fingerprint, existing: matched };
}

function acquireFallbackBinding(
  fingerprint: string,
  existing: FallbackConversationBinding | undefined,
  profile: string,
  messageCount: number,
): FallbackConversationBinding {
  const now = Date.now();
  if (existing) {
    existing.profile = profile;
    existing.activeRequests += 1;
    existing.lastAccessedAt = now;
    return existing;
  }
  const binding: FallbackConversationBinding = {
    profile,
    sentMessageCount: messageCount,
    lastReply: null,
    activeRequests: 1,
    toolCallIds: new Set(),
    lastAccessedAt: now,
  };
  const bucket = fallbackConversations.get(fingerprint) ?? [];
  bucket.push(binding);
  fallbackConversations.set(fingerprint, bucket);
  return binding;
}

function releaseFallbackBinding(
  fingerprint: string,
  binding: FallbackConversationBinding,
  succeeded: boolean,
  messageCount: number,
  created: boolean,
): void {
  binding.activeRequests -= 1;
  binding.lastAccessedAt = Date.now();
  if (succeeded) {
    binding.sentMessageCount = Math.max(binding.sentMessageCount, messageCount);
    return;
  }
  if (created && binding.activeRequests === 0 && binding.toolCallIds.size === 0) {
    const bucket = fallbackConversations.get(fingerprint);
    if (!bucket) return;
    const next = bucket.filter((entry) => entry !== binding);
    if (next.length) fallbackConversations.set(fingerprint, next);
    else fallbackConversations.delete(fingerprint);
  }
}

/** Record tool ownership before forwarding any bytes to the harness. A tee's
 * independent inspection branch can lag behind a fast tool-result POST. */
function trackFallbackToolCalls(binding: FallbackConversationBinding, eventStream: boolean) {
  const decoder = new TextDecoder();
  let pending = "";
  const observe = (text: string) => {
    if (!text || text === "[DONE]") return;
    try {
      const payload = JSON.parse(text) as {
        choices?: Array<{
          delta?: { tool_calls?: Array<{ id?: string }> };
          message?: Messages[number];
        }>;
      };
      for (const choice of payload.choices ?? []) {
        for (const call of choice.delta?.tool_calls ?? choice.message?.tool_calls ?? []) {
          if (call.id) binding.toolCallIds.add(call.id);
        }
        if (choice.message) binding.lastReply = fallbackReplyKey(choice.message);
      }
    } catch {
      // Non-JSON worker errors are classified by the terminal inspection.
    }
  };
  const consume = (text: string) => {
    pending += text;
    if (!eventStream) return;
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, end).replace(/\r$/, "");
      pending = pending.slice(end + 1);
      if (line.startsWith("data:")) observe(line.slice(5).trim());
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      consume(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    flush() {
      consume(decoder.decode());
      if (!eventStream) observe(pending);
      else if (pending.startsWith("data:")) observe(pending.slice(5).trim());
    },
  });
}

async function handleFallbackManagedGatewayChat(input: {
  raw: unknown;
  body: ParsedChatCompletionRequest;
  registry: ProfileRegistry;
  signal: AbortSignal;
  observation: ManagedChatObservation;
}): Promise<Response> {
  let { registry } = input;
  const { body } = input;
  const requestedRoute = resolveFixedModelRoute(body.model, registry);
  const resolved = requestedRoute.kind === "bare-model"
    ? { kind: "bare-model" as const }
    : requestedRoute;
  const autoBare = registry.routing?.mode === "auto" && resolved.kind === "bare-model";
  if (resolved.kind !== "route" && !autoBare) {
    if (resolved.kind === "bare-model") return jsonError(400, "model_selection_required", "Select a model with an explicit profile prefix.");
    if (resolved.kind === "unknown-profile") {
      return jsonError(403, "profile_not_allowed", "The requested profile is not available.", "permission_error");
    }
  }

  const sideChannel = isEphemeralSideChannel(body);
  const { fingerprint, existing } = sideChannel
    ? { fingerprint: "", existing: undefined }
    : lookupFallbackProfile(body, registry);
  const resumingTool = !sideChannel && body.messages.at(-1)?.role === "tool";
  if (resumingTool && !existing) {
    log.info(`Fallback tool resume rejected: requestId=${input.observation.requestId} fingerprint=${fingerprint.slice(0, 12)} reason=no-unique-owner`);
    return jsonError(409, "managed_thread_conflict", "No unique owning conversation exists for these tool results; retry with the original session and tool catalog.", "conflict_error");
  }
  let profile: string | undefined = existing?.profile ?? (resolved.kind === "route" ? resolved.profile : undefined);
  let lease: ManagedAutoPlacementLease | undefined;
  let placementReason: "owned" | "scheduled" | "explicit" = existing ? "owned" : "explicit";

  if (existing && resolved.kind === "route" && existing.profile !== resolved.profile) {
    return jsonError(409, "managed_thread_conflict", "The requested profile conflicts with this conversation's owning profile.", "conflict_error");
  }
  if (resolved.kind === "route") {
    body.model = resolved.model;
  }

  // Never switch workers mid-tool-loop: a parked native MCP tools/call lives on the owning worker.
  if (profile && autoBare && existing && !resumingTool) {
    const currentPort = registry.profiles[profile]?.port;
    if (currentPort) {
      const readiness = await managedWorkerReadiness.refresh({ profile, port: currentPort });
      const recharge = readiness.status === "ready" && !readiness.stale ? readiness.recharge : undefined;
      if (readiness.status !== "ready" || readiness.stale || (recharge && recharge.waitMs > 0)) {
        const res = await placeWithCsvPool({
          registry,
          model: body.model,
          ...(recharge?.account ? { excludingAccount: recharge.account } : {}),
          signal: input.signal,
        });
        registry = res.registry;
        if (res.placement.kind === "selected") {
          profile = res.placement.profile;
          lease = res.placement.lease;
          placementReason = "scheduled";
        }
      }
    }
  }

  if (!profile && autoBare) {
    const res = await placeWithCsvPool({
      registry,
      model: body.model,
      signal: input.signal,
    });
    registry = res.registry;
    if (res.placement.kind !== "selected") {
      return jsonError(503, "no_eligible_profile", "No managed profile is currently eligible for this new thread.", "upstream_error");
    }
    profile = res.placement.profile;
    lease = res.placement.lease;
    placementReason = "scheduled";
  }
  if (!profile) return jsonError(400, "model_selection_required", "Select a model with an explicit profile prefix.");

  if (!existing && !managedProfileControls().availableForNewThreads(profile)) {
    lease?.release();
    return jsonError(503, "profile_disabled", "The selected managed profile is disabled or draining for new threads.", "upstream_error");
  }
  const configured = profileTarget(registry, profile);
  if (!configured) {
    lease?.release();
    return jsonError(existing ? 503 : 502, existing ? "owner_profile_unavailable" : "managed_worker_config", existing ? "The owning managed profile is unavailable." : "The selected managed profile is not configured.", "upstream_error");
  }

  profileEvents.record({
    type: "request_started",
    at: input.observation.startedAt,
    requestId: input.observation.requestId,
    profile,
    model: body.model,
  });
  profileEvents.record({ type: "profile_selected", at: Date.now(), requestId: input.observation.requestId, profile, reason: placementReason });

  log.info(`Fallback dispatch: requestId=${input.observation.requestId} profile=${profile} model=${body.model} reason=${placementReason} auxiliary=${sideChannel} toolResume=${resumingTool} activeRequests=${existing?.activeRequests ?? 0}`);
  const createdBinding = !existing;
  let activeBinding: FallbackConversationBinding | undefined;
  let dispatched = false;
  try {
    const upstream = await forwardToManagedWorker({
      profile,
      port: configured.port,
      body: JSON.stringify({ ...(input.raw as Record<string, unknown>), model: body.model }),
      signal: input.signal,
    }, () => {
      dispatched = true;
      if (!sideChannel) activeBinding = acquireFallbackBinding(fingerprint, existing, profile!, body.messages.length);
      if (lease) lease.begin();
      else profileHealth.begin(profile!);
    });
    const upstreamConversationId = upstream.headers.get("x-m365-conversation-id");
    if (upstreamConversationId) rememberMcpOwner(upstreamConversationId, profile);
    const headers = new Headers();
    const contentType = upstream.headers.get("content-type");
    if (contentType) headers.set("Content-Type", contentType);
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) headers.set("Retry-After", retryAfter);
    headers.set("X-M365-Profile", profile);
    if (!upstream.body) {
      const ok = upstream.ok;
      if (upstream.status >= 500) {
        profileHealth.fail(profile, profileFailurePolicy.observation("transport"));
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
      } else if (ok) {
        profileHealth.succeed(profile);
        profileEvents.record({ type: "request_succeeded", at: Date.now(), requestId: input.observation.requestId });
      } else {
        profileHealth.release(profile);
      }
      if (activeBinding) releaseFallbackBinding(fingerprint, activeBinding, ok, body.messages.length, createdBinding);
      lease?.release();
      return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers });
    }
    const eventStream = (contentType ?? "").includes("text/event-stream");
    const trackedBody = activeBinding
      ? upstream.body.pipeThrough(trackFallbackToolCalls(activeBinding, eventStream))
      : upstream.body;
    const [clientBody, inspectStream] = trackedBody.tee();
    const inspection = inspectBody(inspectStream, upstream, input.observation.onFirstOutput, false).then((result) => {
      const throttled = result.errorCode === "m365_throttled";
      const failure = classifyProfileResponse({
        status: throttled ? 429 : upstream.status,
        errorType: result.errorType,
        errorCode: result.errorCode,
        retryAfter: upstream.headers.get("retry-after"),
      });
      let succeeded = false;
      if (!result.complete || upstream.status >= 500) {
        profileHealth.fail(profile!, profileFailurePolicy.observation("transport"));
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
      } else if (result.errorCode === "priority_access_exhausted") {
        profileHealth.release(profile!);
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "quota_exhausted" });
      } else if (failure) {
        if (failure.failure === "rate_limited" && lease) lease.observeThrottle(failure.retryAfterMs);
        else profileHealth.fail(profile!, profileFailurePolicy.observation(failure.failure, failure.retryAfterMs));
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: failure.failure });
      } else if (result.errorCode || result.errorType) {
        profileHealth.release(profile!);
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
      } else if (upstream.ok) {
        succeeded = true;
        profileHealth.succeed(profile!);
        profileEvents.record({ type: "request_succeeded", at: Date.now(), requestId: input.observation.requestId });
      } else {
        profileHealth.release(profile!);
      }
      if (activeBinding) releaseFallbackBinding(fingerprint, activeBinding, succeeded, body.messages.length, createdBinding);
      lease?.release();
    }).catch(() => {
      profileHealth.fail(profile!, profileFailurePolicy.observation("transport"));
      profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
      if (activeBinding) releaseFallbackBinding(fingerprint, activeBinding, false, body.messages.length, createdBinding);
      lease?.release();
    });
    if (!eventStream) await inspection;
    return new Response(clientBody, { status: upstream.status, statusText: upstream.statusText, headers });
  } catch {
    if (dispatched) {
      profileHealth.fail(profile, profileFailurePolicy.observation("transport"));
      profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
    }
    if (activeBinding) releaseFallbackBinding(fingerprint, activeBinding, false, body.messages.length, createdBinding);
    lease?.release();
    return jsonError(input.signal.aborted ? 499 : 502, "managed_thread_unavailable", "The selected worker is unavailable for this request.", "upstream_error");
  }
}

export async function handleManagedGatewayChat(input: {
  hasThreadIdHeader?: boolean;
  threadIdHeader: string | null;
  raw: unknown;
  body: unknown;
  runtime: GatewayRuntime;
  signal: AbortSignal;
  observation: ManagedChatObservation;
}): Promise<Response> {
  const threadHeader = input.threadIdHeader;
  const headerProvided = input.hasThreadIdHeader ?? threadHeader !== null;
  if (headerProvided && (!threadHeader || threadHeader.length > MAX_THREAD_ID_LENGTH || threadHeader.trim() !== threadHeader || /[,\u0000-\u001f\u007f]/.test(threadHeader))) {
    return jsonError(400, "managed_thread_id_required", "A stable X-M365-Thread-ID header is required for managed requests.");
  }

  let registry: ProfileRegistry;
  let body;
  try {
    registry = loadProfileRegistry();
    registry.routing = { ...registry.routing, mode: input.runtime.registry.routing?.mode ?? registry.routing?.mode };
    body = ChatCompletionRequest.parse(input.body);
  } catch {
    return jsonError(500, "managed_thread_store_unavailable", "Managed routing or durable thread ownership configuration is unavailable.", "server_error");
  }

  if (isEphemeralSideChannel(body)) {
    const originalRoute = resolveFixedModelRoute(body.model, registry);
    if (originalRoute.kind === "unknown-profile") {
      return jsonError(403, "profile_not_allowed", "The requested profile is not available.", "permission_error");
    }
    const requestedModel = body.model;
    body.model = originalRoute.kind === "route"
      ? `${originalRoute.profile}/claude-sonnet-4.6`
      : "claude-sonnet-4.6";
    log.info(`Auxiliary model override: requestId=${input.observation.requestId} requested=${requestedModel} selected=${body.model} scenario=included`);
    // Auxiliary requests are independent of the main thread even if the client
    // reuses its header. Every configured Sonnet 4.6 default is included/native.
    return handleFallbackManagedGatewayChat({
      raw: { ...(input.raw as Record<string, unknown>), model: body.model },
      body,
      registry,
      signal: input.signal,
      observation: input.observation,
    });
  }

  if (!headerProvided || !threadHeader) {
    return handleFallbackManagedGatewayChat({
      raw: input.raw,
      body,
      registry,
      signal: input.signal,
      observation: input.observation,
    });
  }

  let store: ManagedThreadOwnershipStore;
  try {
    store = managedThreadOwnership();
  } catch {
    return jsonError(500, "managed_thread_store_unavailable", "Managed routing or durable thread ownership configuration is unavailable.", "server_error");
  }

  const requestedRoute = resolveFixedModelRoute(body.model, registry);
  const resolved = requestedRoute.kind === "bare-model"
    ? { kind: "bare-model" as const }
    : requestedRoute;
  const autoBare = registry.routing?.mode === "auto" && resolved.kind === "bare-model";
  if (resolved.kind !== "route" && !autoBare) {
    if (resolved.kind === "bare-model") return jsonError(400, "model_selection_required", "Select a model with an explicit profile prefix.");
    if (resolved.kind === "unknown-profile") {
      return jsonError(403, "profile_not_allowed", "The requested profile is not available.", "permission_error");
    }
  }

  const threadId = threadHeader;
  let existing;
  try {
    existing = store.lookup(threadId);
  } catch {
    return jsonError(500, "managed_thread_store_unavailable", "The durable managed thread store is unavailable.", "server_error");
  }
  let profile: string | undefined = existing?.profile ?? (resolved.kind === "route" ? resolved.profile : undefined);
  let lease: ManagedAutoPlacementLease | undefined;
  let placementReason: "owned" | "scheduled" | "explicit" = existing ? "owned" : "explicit";

  if (existing && resolved.kind === "route" && existing.profile !== resolved.profile) {
    return jsonError(409, "managed_thread_conflict", "The requested profile conflicts with this thread's immutable owner.", "conflict_error");
  }
  if (resolved.kind === "route") {
    body.model = resolved.model;
  }
  if (!existing && resolved.kind === "route" && !managedProfileControls().availableForNewThreads(resolved.profile)) {
    return jsonError(503, "profile_disabled", "The selected managed profile is disabled or draining for new threads.", "upstream_error");
  }
  if (!existing && autoBare) {
    const res = await placeWithCsvPool({
      registry,
      model: body.model,
      signal: input.signal,
    });
    registry = res.registry;
    if (res.placement.kind !== "selected") return jsonError(503, "no_eligible_profile", "No managed profile is currently eligible for this new thread.", "upstream_error");
    profile = res.placement.profile;
    lease = res.placement.lease;
    placementReason = "scheduled";
  }
  if (!profile) return jsonError(400, "model_selection_required", "Select a model with an explicit profile prefix.");

  if (!existing && !managedProfileControls().availableForNewThreads(profile)) {
    lease?.release();
    return jsonError(503, "profile_disabled", "The selected managed profile is disabled or draining for new threads.", "upstream_error");
  }
  let configured = profileTarget(registry, profile);
  if (!configured) {
    lease?.release();
    return jsonError(existing ? 503 : 502, existing ? "owner_profile_unavailable" : "managed_worker_config", existing ? "The owning managed profile is unavailable; this thread cannot move to another account." : "The selected managed profile is not configured.", "upstream_error");
  }
  let reservation;
  try {
    reservation = store.reserve({ threadId, profile, backend: "chat", model: body.model });
  } catch (error) {
    lease?.release();
    return managedConflict(error);
  }

  let handoff = false;
  let workerThreadId = reservation.workerThreadId ?? threadId;
  const transcript = registry.routing?.mode === "auto"
    ? { count: body.messages.length, digest: transcriptDigest(body.messages) }
    : undefined;
  try {
    if (autoBare && reservation.state === "bound") {
      const readiness = await managedWorkerReadiness.refresh({ profile, port: configured.port });
      const recharge = readiness.status === "ready" && !readiness.stale ? readiness.recharge : undefined;
      if (recharge && recharge.waitMs > 0) {
        let placementResult: Awaited<ReturnType<typeof placeWithCsvPool>> | undefined;
        if (canHandoff(body.messages, reservation.transcript) && !input.signal.aborted) {
          placementResult = await placeWithCsvPool({
            registry,
            model: body.model,
            excludingAccount: recharge.account,
            signal: input.signal,
          });
          registry = placementResult.registry;
        }
        const placement = placementResult?.placement;
        if (placement?.kind !== "selected") {
          store.releaseBeforeDispatch(threadId);
          return rechargeWait(recharge.waitMs);
        }
        profile = placement.profile;
        configured = { port: registry.profiles[profile]!.port };
        lease = placement.lease;
        placementReason = "scheduled";
        handoff = true;
        workerThreadId = randomUUID();
      }
    }

    profileEvents.record({
      type: "request_started",
      at: input.observation.startedAt,
      requestId: input.observation.requestId,
      profile,
      model: body.model,
    });
    profileEvents.record({ type: "profile_selected", at: Date.now(), requestId: input.observation.requestId, profile, reason: placementReason });

    let descriptor = handoff ? null : reservation.upstream;
    if (!descriptor) {
      const preparedResponse = await prepareManagedThreadAtWorker({
        profile,
        port: configured.port,
        threadId: workerThreadId,
        model: body.model,
        signal: input.signal,
      });
      if (!preparedResponse.ok) {
        const bodyText = await preparedResponse.clone().text().catch(() => "");
        store.releaseBeforeDispatch(threadId);
        lease?.release();
        return responseError(preparedResponse.status, bodyText || JSON.stringify({ error: { type: "upstream_error", code: "managed_worker_unavailable", message: "The worker could not prepare this thread." } }), {
          "Content-Type": preparedResponse.headers.get("content-type") ?? "application/json",
          ...(preparedResponse.headers.get("retry-after") ? { "Retry-After": preparedResponse.headers.get("retry-after")! } : {}),
        });
      }
      const prepared = await preparedResponse.json() as { threadId?: unknown; sessionId?: unknown; conversationId?: unknown };
      if (prepared.threadId !== workerThreadId ||
          typeof prepared.sessionId !== "string" || typeof prepared.conversationId !== "string") {
        store.releaseBeforeDispatch(threadId);
        lease?.release();
        return jsonError(502, "managed_thread_unavailable", "The worker returned an invalid prepared thread identity.", "upstream_error");
      }
      descriptor = { sessionId: prepared.sessionId, conversationId: prepared.conversationId };
      if (!handoff) store.setUpstreamDescriptor(threadId, descriptor);
    }

    if (input.signal.aborted) {
      store.releaseBeforeDispatch(threadId);
      lease?.release();
      return jsonError(499, "managed_request_aborted", "The client disconnected before the managed turn was dispatched.", "upstream_error");
    }
    const dispatchDescriptor = descriptor;
    const upstream = await forwardToManagedWorker({
      profile,
      port: configured.port,
      body: JSON.stringify({ ...(input.raw as Record<string, unknown>), model: body.model }),
      threadId: workerThreadId,
      managedThread: dispatchDescriptor,
      signal: input.signal,
    }, () => {
      store.beginDispatch(threadId, handoff ? { profile, workerThreadId, upstream: dispatchDescriptor } : undefined);
      if (lease) lease.begin();
      else profileHealth.begin(profile);
    });
    return await observeResponse(upstream, store, threadId, profile, input.observation, lease, transcript);
  } catch {
    const record = store.lookup(threadId);
    if (record?.inFlight) {
      if (record.state === "dispatching") {
        markThreadUnavailable(store, threadId);
        profileHealth.fail(profile, profileFailurePolicy.observation("transport"));
        profileEvents.record({ type: "request_failed", at: Date.now(), requestId: input.observation.requestId, failure: "transport" });
      } else {
        try { store.releaseBeforeDispatch(threadId); } catch { /* retain a fail-closed owner if cleanup cannot be proven safe */ }
      }
    }
    lease?.release();
    return jsonError(input.signal.aborted ? 499 : 502, "managed_thread_unavailable", "The selected worker is unavailable for this thread; it will not be retried on another account.", "upstream_error");
  }
}
