import { type ModelSessionOptions, enabledBackends, formatModelId, getAvailableModels, listModelEntries, runtimeCatalog, parseModelPolicy, applyDefaultRoute, policyAllows, filterCatalog, resolveModelRoute as resolveCatalogRoute } from "@m365-copilot/core";
import { ChatCompletionRequest } from "./schemas.js";
import { SessionPool, handleChatCompletion } from "./handler.js";
import { ImageGenerationRequest, handleImageGeneration } from "./images.js";
import { checkAccess, classifyMcpPath, configuredProxyKey, corsHeaders, corsPolicy } from "./access.js";
import { RequestBodyError, readRequestText } from "./request-body.js";
import { McpToolBridge } from "./mcp-bridge.js";

export {
  SessionPool,
  handleChatCompletion,
  isEphemeralSideChannel,
  ManagedThreadSessionError,
  type ManagedThreadKey,
  type ManagedThreadSessionDescriptor,
} from "./handler.js";
export {
  DEFAULT_PROFILES_FILE,
  localProfileName,
  loadProfileRegistry,
  loadRawProfileRegistry,
  resolveProfile,
  applyProfileDefaults,
  profileNames,
  profilePort,
  profilesFilePath,
  resolveDataDir,
  resolveProfileRoutingMode,
  validateNonOverlappingDataDirs,
  splitProfileModel,
  withProfileModels,
  type ModelEntry,
  type ModelsPayload,
  type ProfileConfig,
  type ProfileDefaults,
  type ProfileRegistry,
  type ProfileRoutingConfig,
  type ProfileRoutingMode,
} from "./profiles.js";
export { McpToolBridge, nativeMcpAgentId, nativeMcpTimeoutMs, formatNativeMcpPrompt, formatNativeMcpToolAllowlist, formatNativeMcpToolMismatchResponse, buildNativeMcpResponse, type McpToolBridgeOptions, type McpToolDefinition, type TurnEvent } from "./mcp-bridge.js";
export { RequestBodyError, readRequestJson } from "./request-body.js";
export {
  AdminService,
  type AdminProfileView,
  type AdminManagedConversationView,
  type AdminConversationView,
  type AdminManagedProfileDiagnostic,
  type AdminManagedProfileView,
  type AdminSnapshot,
} from "./admin.js";
export {
  ProfileEventLedger,
  type ProfileEvent,
  type ProfileMetricsSnapshot,
} from "./profile-events.js";
export {
  ProfileFailurePolicy,
  type FailurePolicyOptions,
} from "./profile-failure-policy.js";
export {
  ManagedThreadOwnershipError,
  ManagedThreadOwnershipStore,
  type ManagedThreadInput,
  type ManagedThreadRecord,
  type ManagedThreadState,
  type ManagedThreadUpstreamDescriptor,
  type ManagedThreadOwnershipErrorCode,
} from "./managed-thread-ownership.js";
export {
  ProfileHealthStore,
  type ProfileHealthSeed,
} from "./profile-health-store.js";
export {
  ProfileScheduler,
  profileEligibility,
  type ProfileEligibility,
  type ProfileIneligibility,
  type ProfileSelection,
  type ProfileSelectionResult,
  type SchedulableProfile,
} from "./profile-scheduler.js";
export {
  beginProfileRequest,
  classifyProfileResponse,
  initialProfileHealth,
  noteProfileFailure,
  noteProfileSuccess,
  parseRetryAfterMs,
  profileCoolingDown,
  setProfileProxyHealth,
  type AuthenticationHealth,
  type ProfileFailure,
  type ProfileFailureObservation,
  type ProfileHealth,
  type ProfileResponseObservation,
} from "./profile-health.js";
export { ImageGenerationRequest, handleImageGeneration, orientationForSize } from "./images.js";
export { ChatCompletionRequest, ChatMessage, ToolCall, ToolDefinition, type ParsedChatCompletionRequest } from "./schemas.js";
export {
  isAgentHarnessUserAgent,
  streamErrorsAsText,
  streamErrorText,
  stripGatewayToolTips,
  stripGatewayToolTipsFromMessages,
} from "./harness.js";
export { checkAccess, classifyMcpPath, configuredProxyKey, corsHeaders, corsPolicy, type AccessDecision, type AccessRequest, type CorsPolicy } from "./access.js";
export {
  ACCOUNT_PRIVATE_ENV,
  SENSITIVE_ENV_NAME,
  buildManagedGatewayEnv,
  buildManagedWorkerEnv,
  defaultProfileDataDir,
  managedBaseEnvFrom,
  profileDataDirOf,
  profileDebugLogFile,
  profileLogFile,
  profilePidFile,
} from "./worker-env.js";
export {
  CsvUserPoolStore,
  allocateWorkerPort,
  deriveProfileName,
  isTcpPortAvailable,
  parseCsvFields,
  scanExistingProfileEmails,
  writeProfileRegistryAtomic,
  writeProfileSecretsFile,
  type CsvPoolEntry,
  type CsvPoolState,
} from "./user-pool.js";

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

function modelEntry(id: string, window: number, created: number, extra: Record<string, unknown> = {}, scenario?: string) {
  return {
    id,
    object: "model",
    created,
    owned_by: "microsoft",
    ...(scenario ? { name: `${id} [${scenario} scenario]`, x_m365_scenario: scenario } : {}),
    context_window: window,
    max_context_length: window,
    max_input_tokens: window,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    ...extra,
  };
}

// Experiment harness (docs/hypotheses.md §71): with M365_LIST_ROUTE_VARIANTS=1 the
// catalog also advertises explicit transport/agent combos as selectable model IDs,
// so a harness (omp) can pick e.g. `claude-opus-5.5-streamhub-native` and the proxy
// parses the suffixes (core resolveModelRoute). Off by default so normal catalogs
// stay clean. The base set is the newer models worth comparing.
const ROUTE_VARIANT_BASES = [
  "claude-opus-4.8", "claude-opus-5.5", "claude-sonnet-5.5", "claude-sonnet-5",
  "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-think-deeper",
  "claude-auto",
];
const ROUTE_VARIANT_SUFFIXES = ["chathub-native", "chathub-agentless", "streamhub-native", "streamhub-agentless"];

/** The suffixed combo IDs to advertise under M365_LIST_ROUTE_VARIANTS=1; empty otherwise. */
export function routeVariantIds(): string[] {
  if (process.env.M365_LIST_ROUTE_VARIANTS !== "1") return [];
  return ROUTE_VARIANT_BASES.flatMap((b) => ROUTE_VARIANT_SUFFIXES.map((s) => `${b}-${s}`));
}

// Not advertised in /v1/models: served as a GPT-5 impostor on every account read
// so far; real Fable needs a credited account's paid scenario (§71 F71.1-F71.3).
// The tone mapping stays, so an explicit `claude-fable-*` id still routes.
const CATALOG_HIDDEN = /^claude-fable/;

function chatModelsPayload(created: number) {
  const policy = parseModelPolicy();
  const base = filterCatalog(getAvailableModels().filter((id) => !CATALOG_HIDDEN.test(id)), policy);
  const variants = filterCatalog(routeVariantIds(), policy);
  return {
    object: "list" as const,
    data: [
      ...base.map((id) => modelEntry(id, CONTEXT_WINDOW_TOKENS, created, {}, resolveCatalogRoute(applyDefaultRoute(id, policy)).scenarioOverride)),
      ...variants.map((id) => modelEntry(id, CONTEXT_WINDOW_TOKENS, created, { x_m365_route_variant: true }, resolveCatalogRoute(applyDefaultRoute(id, policy)).scenarioOverride)),
    ],
  };
}

/** Build only the static Chat catalog without probing Cowork/Code runtime state. */
export function buildChatModelsPayload() {
  return chatModelsPayload(Math.floor(Date.now() / 1000));
}

/** Build the OpenAI-compatible `GET /v1/models` payload: every Chat model ID, as
 *  before, then one ID per model on each enabled backend (M365_BACKENDS), named
 *  `<model>(<backend>)[_<window>][_credit]` (core backends.ts). A suffixed ID
 *  advertises the window it names, when measured. Cowork and Code list what the
 *  agent runtime's catalog has now (kept 10 min; the built-in table when it
 *  can't be read). */
export async function buildModelsPayload() {
  const created = Math.floor(Date.now() / 1000);
  const backends = enabledBackends();
  const catalog = backends.some((b) => b !== "chat") ? await runtimeCatalog() : null;
  const policy = parseModelPolicy();
  return {
    object: "list" as const,
    data: [
      ...chatModelsPayload(created).data,
      ...listModelEntries(backends, catalog)
        .filter((m) => policyAllows(applyDefaultRoute(formatModelId(m), policy), policy).allowed)
        .map((m) =>
          modelEntry(formatModelId(m), m.window ?? CONTEXT_WINDOW_TOKENS, created, {
            x_m365_backend: m.backend,
            x_m365_model: m.base,
            x_m365_uses_credits: m.credits,
            ...(m.window ? { x_m365_measured_window: m.window } : {}),
          }, resolveCatalogRoute(applyDefaultRoute(formatModelId(m), policy)).scenarioOverride),
        ),
    ],
  };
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
export function createApp(sessionOptions: ModelSessionOptions = {}): FetchApp {
  configuredProxyKey();
  const pool = new SessionPool(sessionOptions);
  const mcpBridge = new McpToolBridge();

  async function fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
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

    const mcp = classifyMcpPath(pathname);
    if (mcp === "bare" || mcp === "keyed") return withCors(await mcpBridge.handleRequest(req));

    if (method === "GET" && pathname === "/v1/models") {
      return withCors(json(200, await buildModelsPayload()));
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
      return withCors(await handleChatCompletion(body, pool, {
        signal: req.signal,
        userAgent: req.headers.get("user-agent"),
        mcpBridge,
      }));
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
