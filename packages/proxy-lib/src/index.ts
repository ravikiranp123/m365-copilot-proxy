import { type Backend, type ModelEntry, type ModelSessionOptions, defaultBackend, enabledBackends, formatModelId, getAvailableModels, isRuntimeBackend, listModelEntries, officeAgentFor, officeAgentTakesClientTools, resolveModelRoute, runtimeCatalog } from "@m365-copilot/core";
import { isOfficeNativeEnabled } from "./native-mcp.js";
import { ChatCompletionRequest } from "./schemas.js";
import { SessionPool, handleChatCompletion } from "./handler.js";
import { ImageGenerationRequest, handleImageGeneration } from "./images.js";
import { checkAccess, corsHeaders, corsPolicy } from "./access.js";
import { classifyMcpPath } from "./mcp-access.js";
import { createNativeMcpHandler } from "./mcp-server/handler.js";
import { RequestBodyError, readRequestText } from "./request-body.js";
import { ResponsesRequest, codexCatalog, handleResponses, isCodexClient } from "./responses.js";
import { MessagesRequest, anthropicError, countTokens, handleMessages } from "./messages.js";
import { clientSessionIdentity, type IdentityBody } from "./client-identity.js";
import { profileRegistryFromEnv, withProfile } from "./profile-registry.js";

export { SessionPool, handleChatCompletion } from "./handler.js";
export { RequestBodyError, readRequestJson } from "./request-body.js";
export { ImageGenerationRequest, handleImageGeneration, orientationForSize } from "./images.js";
export { ChatCompletionRequest, ChatMessage, ToolCall, ToolDefinition } from "./schemas.js";
export { CODEX_BRIEF, ResponsesRequest, codexCatalog, handleResponses, isCodexClient, responsesToChat } from "./responses.js";
export { MessagesRequest, anthropicError, countTokens, handleMessages, messagesToChat } from "./messages.js";
export { clientSessionIdentity, clientSessionKey, SESSION_HEADER_ORDER, SESSION_KEY_MAX_LENGTH, type ClientSessionIdentity, type HeadersLike, type IdentityBody } from "./client-identity.js";
export {
  isAgentHarnessUserAgent,
  streamErrorsAsText,
  streamErrorText,
  stripGatewayToolTips,
  stripGatewayToolTipsFromMessages,
} from "./harness.js";
export { checkAccess, corsHeaders, corsPolicy, type AccessDecision, type AccessRequest, type CorsPolicy } from "./access.js";
export { DASHBOARD_HTML, dashboardState, tailLog, type DashboardState } from "./dashboard.js";
export { meteringWarmupState, warmMetering, type WarmupState } from "./metering-warmup.js";

// Native MCP, bridge, callback handler and keyed-/mcp access: one barrel so this
// upstream index carries a single native export line (merge-friendly).
export * from "./native/index.js";

// In-process multi-profile routing: one barrel line (merge-friendly).
export * from "./profiles/index.js";

// Re-export tool utilities from core
export {
  formatMessages,
  formatToolDefinitions,
  parseToolCalls,
  getMessageContent,
  type Message,
  type ToolDef,
  type ToolChoice,
  type ParsedToolCall,
  type ParseResult,
} from "@m365-copilot/core";

// --- Shared response payloads (reused by the Nitro routes in @m365-copilot/proxy) ---

/** Static body for `GET /health`. */
export const HEALTH_PAYLOAD = { status: "ok" } as const;

// Window/output hints surfaced to harnesses on /v1/models so they can size
// context packing and output expectations. These are ADVERTISED hints only — M365
// enforces its own limits server-side; the number here just stops harnesses from
// pre-truncating our prompts/output. Empirically (docs/hypotheses.md F9) M365 accepts
// ≥500k tokens of input (retrieval-backed); the old ~3k output hint made harnesses
// cap generation far below what a coding turn needs. Advertise a roomy 1M window +
// 1M output (in line with modern large-context models) so nothing client-side clips.
// Override via env.
const CONTEXT_WINDOW_TOKENS = Number(process.env.M365_CONTEXT_WINDOW) || 1_000_000;
const MAX_OUTPUT_TOKENS = Number(process.env.M365_MAX_OUTPUT_TOKENS) || 1_000_000;

/**
 * What `/v1/models` says of an Office app's entry beyond its ID: a name for a
 * harness's model picker (`Sonnet 5.5 · Excel · native tools`), and whether its
 * tool requests take the native path. A harness that shows `name` (pi, omp,
 * OpenCode through proxyctl) then tells Excel's native entries from its GPT ones,
 * which keep the prompt route, and from the ones billed by Copilot credits.
 */
function officeEntryFields(m: ModelEntry): Record<string, unknown> {
  const app = officeAgentFor(m.backend);
  if (!app) return {};
  const native = isOfficeNativeEnabled() && officeAgentTakesClientTools(app, m.base);
  const tags = [app.name, ...(native ? ["native tools"] : []), ...(m.credits ? ["Copilot credits"] : [])];
  return { name: `${m.label ?? m.base} · ${tags.join(" · ")}`, x_m365_native_tools: native };
}

/** Build the OpenAI-compatible `GET /v1/models` payload: every Chat model ID, as
 *  before, then one ID per model on each enabled backend (M365_BACKENDS), named
 *  `<model>(<backend>)[_<window>][_credit]` (core backends.ts), an Office app's
 *  without the window. Each of those advertises the window measured for it, when
 *  there is one. When the bare IDs already route to Chat (the default backend),
 *  the `(chat)` IDs duplicate them and aren't listed; they still route when sent.
 *  Cowork and Code list what the agent runtime's catalog has now (kept 10 min;
 *  the built-in table when it can't be read). */
export async function buildModelsPayload() {
  const created = Math.floor(Date.now() / 1000);
  const backends = enabledBackends();
  // Read once for the whole list: a bad M365_DEFAULT_BACKEND logs once, not once per model.
  const bareBackend = defaultBackend();
  const catalog = backends.some(isRuntimeBackend) ? await runtimeCatalog() : null;
  // Chat turns take images; the agent runtime's and an Office app's agent's don't (their sessions pass no attachments).
  const entry = (id: string, window: number, backend: Backend, extra: Record<string, unknown> = {}) => ({
    id,
    object: "model",
    created,
    owned_by: "microsoft",
    // Non-standard but widely-read by OpenAI-compatible harnesses. Several
    // aliases because clients disagree on the key name. Unknown keys are
    // ignored by strict clients.
    context_window: window,
    max_context_length: window,
    max_input_tokens: window,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    input_modalities: backend === "chat" ? ["text", "image"] : ["text"],
    ...extra,
  });
  return {
    object: "list",
    data: [
      ...getAvailableModels().map((id) => entry(id, CONTEXT_WINDOW_TOKENS, resolveModelRoute(id, bareBackend).backend)),
      ...listModelEntries(backends, catalog).filter((m) => !(m.backend === "chat" && bareBackend === "chat")).map((m) =>
        entry(formatModelId(m), m.window ?? CONTEXT_WINDOW_TOKENS, m.backend, {
          x_m365_backend: m.backend,
          x_m365_model: m.base,
          x_m365_uses_credits: m.credits,
          ...(m.officeModel ? { x_m365_office_model: m.officeModel } : {}),
          ...officeEntryFields(m),
          ...(m.window ? { x_m365_measured_window: m.window } : {}),
        }),
      ),
    ],
  };
}

/** The `GET /v1/models` body for whoever asks: Codex gets its model catalog (its
 *  prompt and tools, `codexCatalog`) beside the OpenAI list, an Anthropic client
 *  (`anthropic-version`) the Anthropic list, everyone else the OpenAI list. */
export async function modelsPayloadFor(req: { url: URL; userAgent?: string | null; anthropicVersion?: string | null }) {
  const payload = await buildModelsPayload();
  if (isCodexClient(req.userAgent, req.url)) return { ...payload, ...codexCatalog(payload.data) };
  if (req.anthropicVersion) {
    const data = payload.data.map((m) => ({ type: "model", id: m.id, display_name: m.id, created_at: new Date(m.created * 1000).toISOString() }));
    return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
  }
  return payload;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A minimal Web fetch handler — the same shape Hono exposed via `app.fetch`. */
/** Fetch JSON uses replacement decoding and native JSON.parse errors. */
async function readFetchJson(req: Request): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) return JSON.parse("");
  let text: string;
  try {
    text = await readRequestText({ [Symbol.asyncIterator]: () => ({ next: () => reader.read() }) }, req.headers.get("content-length"), false);
  } catch (err) {
    // Cancellation must not delay a refusal if the producer never settles.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
    throw err;
  }
  reader.releaseLock();
  return JSON.parse(text);
}

export interface FetchApp {
  fetch(req: Request): Promise<Response>;
}

/**
 * Create a framework-free fetch handler that serves an OpenAI-compatible API
 * backed by M365 Copilot. Each distinct conversation automatically gets its own
 * M365 session via the SessionPool.
 *
 * This is the embeddable entry point used by the tests, `proxy-verify`, and the
 * openclaw-plugin. The standalone server is the Nitro app in `@m365-copilot/proxy`,
 * whose routes reuse the same `handleChatCompletion` / `buildModelsPayload` helpers.
 */
/** The tool-call ids a request returns results for (chat `role:tool`, Anthropic
 *  `tool_result` blocks, Responses `function_call_output`). Used to spot a native
 *  continuation so the profile budget move never strands a parked call. */
function returnedToolCallIds(body: unknown): string[] {
  const ids: string[] = [];
  const b = body as { messages?: unknown[]; input?: unknown[] };
  for (const m of Array.isArray(b?.messages) ? b.messages : []) {
    const msg = m as { role?: string; tool_call_id?: unknown; content?: unknown[] };
    if (msg?.role === "tool" && typeof msg.tool_call_id === "string") ids.push(msg.tool_call_id);
    for (const c of Array.isArray(msg?.content) ? msg.content : []) {
      const block = c as { type?: string; tool_use_id?: unknown };
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") ids.push(block.tool_use_id);
    }
  }
  for (const it of Array.isArray(b?.input) ? b.input : []) {
    const item = it as { type?: string; call_id?: unknown };
    if (item?.type === "function_call_output" && typeof item.call_id === "string") ids.push(item.call_id);
  }
  return ids;
}

export function createApp(sessionOptions: ModelSessionOptions = {}): FetchApp {
  const pool = new SessionPool(sessionOptions);
  const mcpHandler = pool.mcpBridge ? createNativeMcpHandler(pool.mcpBridge) : null;
  const profiles = profileRegistryFromEnv();

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method.toUpperCase();
    const origin = req.headers.get("origin");
    const cors = corsHeaders(corsPolicy(), origin);
    const withCors = (res: Response): Response => {
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    };

    const access = checkAccess({
      method,
      pathname,
      origin,
      authorization: req.headers.get("authorization"),
      apiKey: req.headers.get("x-api-key"),
      hosts: [req.headers.get("host") ?? new URL(req.url).host, req.headers.get("x-forwarded-host")],
    });
    if (access.kind === "deny") {
      return withCors(json(access.status, { error: { message: access.message, type: "invalid_request_error" } }));
    }

    if (method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    if (method === "GET" && pathname === "/health") {
      return withCors(json(200, HEALTH_PAYLOAD));
    }

    // The MCP callback endpoint Microsoft's orchestrator posts to. access.ts has
    // already authenticated the path; here it is served when the native path is on.
    if (method === "POST" && classifyMcpPath(pathname).kind !== "none") {
      if (!mcpHandler) return withCors(json(404, { error: { message: "Native MCP is not enabled", type: "invalid_request_error" } }));
      return withCors(await mcpHandler.fetch(req));
    }

    if (method === "GET" && pathname === "/v1/models") {
      return withCors(json(200, await modelsPayloadFor({
        url,
        userAgent: req.headers.get("user-agent"),
        anthropicVersion: req.headers.get("anthropic-version"),
      })));
    }

    if (method === "POST" && pathname === "/v1/responses") {
      let body: ResponsesRequest;
      try {
        body = ResponsesRequest.parse(await readFetchJson(req));
      } catch (err: any) {
        return withCors(
          json(err instanceof RequestBodyError ? err.status : 400, { error: { message: err.message, type: "invalid_request_error" } }),
        );
      }
      const id = clientSessionIdentity(req.headers, body as IdentityBody);
      // A routing error answers in this endpoint's error shape, not as a raw rejection.
      try {
        return withCors(await withProfile(profiles, id.key, body, () => handleResponses(body, pool, { signal: req.signal, userAgent: req.headers.get("user-agent"), sessionKey: id.key, sessionKeySource: id.source }), { isNativeCallParked: () => pool.isNativeCallParked(returnedToolCallIds(body)), userAgent: req.headers.get("user-agent") }));
      } catch (err) {
        return withCors(json(500, { error: { message: err instanceof Error ? err.message : String(err), type: "server_error" } }));
      }
    }

    if (method === "POST" && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens")) {
      let body: MessagesRequest;
      try {
        body = MessagesRequest.parse(await readFetchJson(req));
      } catch (err: any) {
        return withCors(anthropicError(err instanceof RequestBodyError ? err.status : 400, err.message));
      }
      if (pathname === "/v1/messages/count_tokens") return withCors(json(200, { input_tokens: countTokens(body) }));
      // The Messages body carries no prompt_cache_key; a header is the only id here (metadata.user_id is read inside).
      const id = clientSessionIdentity(req.headers);
      try {
        return withCors(await withProfile(profiles, id.key, body, () => handleMessages(body, pool, { signal: req.signal, userAgent: req.headers.get("user-agent"), sessionKey: id.key, sessionKeySource: id.key ? id.source : undefined }), { isNativeCallParked: () => pool.isNativeCallParked(returnedToolCallIds(body)), userAgent: req.headers.get("user-agent") }));
      } catch (err) {
        return withCors(anthropicError(500, err instanceof Error ? err.message : String(err)));
      }
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      let body: ReturnType<typeof ChatCompletionRequest.parse>;
      try {
        body = ChatCompletionRequest.parse(await readFetchJson(req));
      } catch (err: any) {
        return withCors(
          json(err instanceof RequestBodyError ? err.status : 400, { error: { message: err.message, type: "invalid_request_error" } }),
        );
      }
      // req.signal aborts when the client disconnects → cancels the M365 turn.
      const id = clientSessionIdentity(req.headers, body as IdentityBody);
      return withCors(await withProfile(profiles, id.key, body, () => handleChatCompletion(body, pool, {
        signal: req.signal,
        userAgent: req.headers.get("user-agent"),
        sessionKey: id.key,
        sessionKeySource: id.source,
      }), { isNativeCallParked: () => pool.isNativeCallParked(returnedToolCallIds(body)), userAgent: req.headers.get("user-agent") }));
    }

    if (method === "POST" && pathname === "/v1/images/generations") {
      let body: ImageGenerationRequest;
      try {
        body = ImageGenerationRequest.parse(await readFetchJson(req));
      } catch (err: any) {
        return withCors(
          json(err instanceof RequestBodyError ? err.status : 400, { error: { message: err.message, type: "invalid_request_error" } }),
        );
      }
      return withCors(await handleImageGeneration(body, { signal: req.signal }));
    }

    return withCors(
      json(404, { error: { message: "Not found", type: "invalid_request_error" } }),
    );
  }

  return { fetch };
}
