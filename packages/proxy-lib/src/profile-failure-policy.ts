import type {
  ProfileFailure,
  ProfileFailureObservation,
  ProfileHealth,
} from "./profile-health.js";

export interface FailurePolicyOptions {
  rateLimitMs?: number;
  quotaMs?: number;
  overloadedMs?: number;
  firstTokenTimeoutMs?: number;
  transportMs?: number;
  proxyMs?: number;
  authMs?: number;
  maxRetryAfterMs?: number;
}

const DEFAULTS = {
  rateLimitMs: 90_000,
  quotaMs: 5 * 60_000,
  overloadedMs: 30_000,
  firstTokenTimeoutMs: 15_000,
  transportMs: 10_000,
  proxyMs: 10_000,
  authMs: 5 * 60_000,
  maxRetryAfterMs: 24 * 60 * 60_000,
} as const;

function defaultCooldown(
  failure: ProfileFailure,
  o: Required<FailurePolicyOptions>,
): number {
  switch (failure) {
    case "auth_expired":
    case "auth_denied":
      return o.authMs;
    case "rate_limited":
      return o.rateLimitMs;
    case "quota_exhausted":
      return o.quotaMs;
    case "upstream_overloaded":
      return o.overloadedMs;
    case "first_token_timeout":
      return o.firstTokenTimeoutMs;
    case "transport":
      return o.transportMs;
    case "proxy":
      return o.proxyMs;
  }
}

export class ProfileFailurePolicy {
  private readonly options: Required<FailurePolicyOptions>;

  constructor(options: FailurePolicyOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  observation(
    failure: ProfileFailure,
    retryAfterMs?: number | null,
  ): ProfileFailureObservation {
    const supplied =
      typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs >= 0
        ? Math.min(retryAfterMs, this.options.maxRetryAfterMs)
        : null;
    return {
      failure,
      ...(supplied !== null
        ? { retryAfterMs: supplied }
        : { cooldownMs: defaultCooldown(failure, this.options) }),
    };
  }

  /**
   * Eligibility for a NEW conversation. Sticky continuations do not call this:
   * ownership is authoritative even when the owner is currently unusable.
   */
  eligibleForNewConversation(health: ProfileHealth, now = Date.now()): boolean {
    if (!health.enabled || !health.proxyHealthy) return false;
    if (health.authentication === "expired" || health.authentication === "denied") {
      return false;
    }
    return health.cooldownUntil === null || now >= health.cooldownUntil;
  }
}
