import { describe, expect, it } from "vitest";
import { initialProfileHealth, noteProfileFailure } from "./profile-health.js";
import { ProfileFailurePolicy } from "./profile-failure-policy.js";

describe("ProfileFailurePolicy", () => {
  it("uses trustworthy Retry-After ahead of the class default", () => {
    const p = new ProfileFailurePolicy({ rateLimitMs: 90_000 });
    expect(p.observation("rate_limited", 12_000)).toEqual({
      failure: "rate_limited",
      retryAfterMs: 12_000,
    });
  });

  it("bounds absurd Retry-After values", () => {
    const p = new ProfileFailurePolicy({ maxRetryAfterMs: 60_000 });
    expect(p.observation("quota_exhausted", 99_000_000)).toEqual({
      failure: "quota_exhausted",
      retryAfterMs: 60_000,
    });
  });

  it("gives each transient class an explicit default cooldown", () => {
    const p = new ProfileFailurePolicy({
      rateLimitMs: 1,
      quotaMs: 2,
      overloadedMs: 3,
      firstTokenTimeoutMs: 4,
      transportMs: 5,
      proxyMs: 6,
      authMs: 7,
    });
    expect(p.observation("rate_limited")).toEqual({ failure: "rate_limited", cooldownMs: 1 });
    expect(p.observation("quota_exhausted")).toEqual({ failure: "quota_exhausted", cooldownMs: 2 });
    expect(p.observation("upstream_overloaded")).toEqual({ failure: "upstream_overloaded", cooldownMs: 3 });
    expect(p.observation("first_token_timeout")).toEqual({ failure: "first_token_timeout", cooldownMs: 4 });
    expect(p.observation("transport")).toEqual({ failure: "transport", cooldownMs: 5 });
    expect(p.observation("proxy")).toEqual({ failure: "proxy", cooldownMs: 6 });
    expect(p.observation("auth_expired")).toEqual({ failure: "auth_expired", cooldownMs: 7 });
    expect(p.observation("auth_denied")).toEqual({ failure: "auth_denied", cooldownMs: 7 });
  });

  it("excludes cooling profiles from new placement and restores them on expiry", () => {
    const p = new ProfileFailurePolicy({ rateLimitMs: 5_000 });
    const health = noteProfileFailure(
      { ...initialProfileHealth({ proxyHealthy: true }), authentication: "healthy", activeRequests: 1 },
      p.observation("rate_limited"),
      1_000,
    );
    expect(p.eligibleForNewConversation(health, 5_999)).toBe(false);
    expect(p.eligibleForNewConversation(health, 6_000)).toBe(true);
  });

  it("does not consider auth-unhealthy or proxy-down profiles eligible even after time passes", () => {
    const p = new ProfileFailurePolicy();
    expect(p.eligibleForNewConversation({
      ...initialProfileHealth({ proxyHealthy: true }),
      authentication: "denied",
    }, Number.MAX_SAFE_INTEGER)).toBe(false);
    expect(p.eligibleForNewConversation({
      ...initialProfileHealth({ proxyHealthy: false }),
      authentication: "healthy",
    }, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});
