export type ProfileFailure =
  | "auth_expired"
  | "auth_denied"
  | "rate_limited"
  | "quota_exhausted"
  | "upstream_overloaded"
  | "first_token_timeout"
  | "transport"
  | "proxy";

export type AuthenticationHealth = "unknown" | "healthy" | "expired" | "denied";

export interface ProfileHealth {
  enabled: boolean;
  authentication: AuthenticationHealth;
  proxyHealthy: boolean;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailure: ProfileFailure | null;
  consecutiveFailures: number;
  cooldownUntil: number | null;
  retryAfterMs: number | null;
  activeRequests: number;
  requestCount: number;
  models: readonly string[];
}

export interface ProfileFailureObservation {
  failure: ProfileFailure;
  /** Milliseconds requested by a trustworthy Retry-After source. */
  retryAfterMs?: number | null;
  /** Explicit policy cooldown. Retry-After wins when both are supplied. */
  cooldownMs?: number | null;
}

export function initialProfileHealth(
  options: {
    enabled?: boolean;
    proxyHealthy?: boolean;
    models?: readonly string[];
  } = {},
): ProfileHealth {
  return {
    enabled: options.enabled ?? true,
    authentication: "unknown",
    proxyHealthy: options.proxyHealthy ?? false,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailure: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
    retryAfterMs: null,
    activeRequests: 0,
    requestCount: 0,
    models: [...(options.models ?? [])],
  };
}

export function beginProfileRequest(health: ProfileHealth): ProfileHealth {
  return {
    ...health,
    activeRequests: health.activeRequests + 1,
    requestCount: health.requestCount + 1,
  };
}

export function releaseProfileRequest(health: ProfileHealth): ProfileHealth {
  return {
    ...health,
    activeRequests: Math.max(0, health.activeRequests - 1),
  };
}

export function noteProfileSuccess(
  health: ProfileHealth,
  now = Date.now(),
): ProfileHealth {
  return {
    ...health,
    authentication: "healthy",
    lastSuccessAt: Math.max(health.lastSuccessAt ?? -Infinity, now),
    consecutiveFailures: 0,
    cooldownUntil: null,
    retryAfterMs: null,
    activeRequests: Math.max(0, health.activeRequests - 1),
  };
}

export function noteProfileFailure(
  health: ProfileHealth,
  observation: ProfileFailureObservation,
  now = Date.now(),
): ProfileHealth {
  const retryAfterMs = finiteNonNegative(observation.retryAfterMs);
  const cooldownMs = retryAfterMs ?? finiteNonNegative(observation.cooldownMs);
  return {
    ...health,
    authentication:
      observation.failure === "auth_expired" ? "expired"
        : observation.failure === "auth_denied" ? "denied"
          : health.authentication,
    lastFailureAt: Math.max(health.lastFailureAt ?? -Infinity, now),
    lastFailure: observation.failure,
    consecutiveFailures: health.consecutiveFailures + 1,
    cooldownUntil: cooldownMs === null ? health.cooldownUntil : now + cooldownMs,
    retryAfterMs,
    activeRequests: Math.max(0, health.activeRequests - 1),
  };
}

export function profileCoolingDown(
  health: ProfileHealth,
  now = Date.now(),
): boolean {
  return health.cooldownUntil !== null && now < health.cooldownUntil;
}

export function setProfileProxyHealth(
  health: ProfileHealth,
  proxyHealthy: boolean,
): ProfileHealth {
  return { ...health, proxyHealthy };
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export interface ProfileResponseObservation {
  status: number;
  errorType?: string | null;
  errorCode?: string | null;
  retryAfter?: string | null;
}

/**
 * Normalize the proxy's own structured terminal response into account-health
 * semantics. Deliberately ignores error prose: callers should not depend on
 * Microsoft's wording.
 *
 * Client/input failures (4xx other than auth/rate-limit) and safety/model-route
 * refusals are not account-health failures, so they return null.
 */
export function classifyProfileResponse(
  observation: ProfileResponseObservation,
): ProfileFailureObservation | null {
  const retryAfterMs = parseRetryAfterMs(observation.retryAfter);
  const code = observation.errorCode ?? "";
  const type = observation.errorType ?? "";

  if (observation.status === 401) return { failure: "auth_expired" };
  if (observation.status === 403) {
    if (code === "model_not_permitted") return null;
    return { failure: "auth_denied" };
  }

  if (observation.status === 429) {
    if (
      code === "daily_turn_quota_exhausted" ||
      code === "priority_access_exhausted"
    ) {
      return { failure: "quota_exhausted", retryAfterMs };
    }
    return { failure: "rate_limited", retryAfterMs };
  }

  if (observation.status === 503) {
    return { failure: "upstream_overloaded", retryAfterMs };
  }

  if (code === "first_token_timeout") {
    return { failure: "first_token_timeout", retryAfterMs };
  }

  if (type === "transport_error" || code === "transport_error") {
    return { failure: "transport", retryAfterMs };
  }

  if (observation.status >= 500) {
    return { failure: "proxy", retryAfterMs };
  }

  return null;
}

/** Parse an HTTP Retry-After delta-seconds or HTTP-date into milliseconds. */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now = Date.now(),
): number | null {
  const raw = value?.trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) ? seconds * 1_000 : null;
  }

  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - now);
}
