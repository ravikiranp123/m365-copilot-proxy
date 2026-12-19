import { describe, expect, it } from "vitest";
import {
  beginProfileRequest,
  classifyProfileResponse,
  initialProfileHealth,
  noteProfileFailure,
  noteProfileSuccess,
  profileCoolingDown,
  releaseProfileRequest,
  setProfileProxyHealth,
} from "./profile-health.js";

describe("profile health", () => {
  it("tracks request lifecycle and recovers transient state on success", () => {
    let h = initialProfileHealth({ proxyHealthy: true });
    h = beginProfileRequest(h);
    expect(h).toMatchObject({ activeRequests: 1, requestCount: 1 });

    h = noteProfileFailure(h, { failure: "transport", cooldownMs: 5_000 }, 1_000);
    expect(h).toMatchObject({
      activeRequests: 0,
      consecutiveFailures: 1,
      lastFailure: "transport",
      lastFailureAt: 1_000,
      cooldownUntil: 6_000,
    });

    h = beginProfileRequest(h);
    h = noteProfileSuccess(h, 2_000);
    expect(h).toMatchObject({
      authentication: "healthy",
      activeRequests: 0,
      requestCount: 2,
      consecutiveFailures: 0,
      lastSuccessAt: 2_000,
      cooldownUntil: null,
      retryAfterMs: null,
    });
  });

  it("keeps proxy liveness independent from account/auth health", () => {
    let h = initialProfileHealth({ proxyHealthy: true });
    h = beginProfileRequest(h);
    h = noteProfileFailure(h, { failure: "auth_expired" }, 10);
    expect(h.authentication).toBe("expired");
    expect(h.proxyHealthy).toBe(true);

    h = setProfileProxyHealth(h, false);
    expect(h.proxyHealthy).toBe(false);
    expect(h.authentication).toBe("expired");
  });

  it("distinguishes denied authentication from expiration", () => {
    let h = beginProfileRequest(initialProfileHealth());
    h = noteProfileFailure(h, { failure: "auth_denied" }, 20);
    expect(h.authentication).toBe("denied");
    expect(h.lastFailure).toBe("auth_denied");
  });

  it("uses Retry-After in preference to a policy cooldown", () => {
    let h = beginProfileRequest(initialProfileHealth());
    h = noteProfileFailure(
      h,
      { failure: "rate_limited", retryAfterMs: 12_000, cooldownMs: 90_000 },
      1_000,
    );
    expect(h.retryAfterMs).toBe(12_000);
    expect(h.cooldownUntil).toBe(13_000);
    expect(profileCoolingDown(h, 12_999)).toBe(true);
    expect(profileCoolingDown(h, 13_000)).toBe(false);
  });

  it("does not corrupt counters or cooldowns with invalid durations", () => {
    let h = initialProfileHealth();
    h = noteProfileFailure(h, { failure: "upstream_overloaded", retryAfterMs: -1 }, 1_000);
    expect(h.activeRequests).toBe(0);
    expect(h.retryAfterMs).toBe(null);
    expect(h.cooldownUntil).toBe(null);

    h = noteProfileSuccess(h, 2_000);
    expect(h.activeRequests).toBe(0);
  });

  it("keeps model capability observations profile-scoped and immutable by callers", () => {
    const models = ["gpt-5.5"];
    const h = initialProfileHealth({ models });
    models.push("claude-opus");
    expect(h.models).toEqual(["gpt-5.5"]);
  });
});

describe("profile response classification", () => {
  it("separates auth expiry and denial without treating model policy denials as auth failures", () => {
    expect(classifyProfileResponse({ status: 401 })).toEqual({ failure: "auth_expired" });
    expect(classifyProfileResponse({ status: 403 })).toEqual({ failure: "auth_denied" });
    expect(classifyProfileResponse({ status: 403, errorCode: "model_not_permitted" })).toBeNull();

    let h = initialProfileHealth({ proxyHealthy: true });
    h = beginProfileRequest(h);
    h = noteProfileFailure(h, { failure: "transport", cooldownMs: 5_000 }, 1_000);
    h = beginProfileRequest(h);
    h = releaseProfileRequest(h);
    expect(h).toMatchObject({ activeRequests: 0, consecutiveFailures: 1, cooldownUntil: 6_000 });
  });

  it("separates quota exhaustion from ordinary rate limiting and carries Retry-After", async () => {
    const { classifyProfileResponse } = await import("./profile-health.js");
    expect(classifyProfileResponse({
      status: 429,
      errorType: "rate_limit_error",
      errorCode: "priority_access_exhausted",
      retryAfter: "12",
    })).toEqual({ failure: "quota_exhausted", retryAfterMs: 12_000 });

    expect(classifyProfileResponse({
      status: 429,
      errorType: "rate_limit_error",
      errorCode: "m365_throttled",
    })).toEqual({ failure: "rate_limited", retryAfterMs: null });
  });

  it("classifies overload, first-token timeout, transport and generic proxy failures", async () => {
    const { classifyProfileResponse } = await import("./profile-health.js");
    expect(classifyProfileResponse({ status: 503 })).toEqual({ failure: "upstream_overloaded", retryAfterMs: null });
    expect(classifyProfileResponse({ status: 504, errorCode: "first_token_timeout" })).toEqual({ failure: "first_token_timeout", retryAfterMs: null });
    expect(classifyProfileResponse({ status: 502, errorType: "transport_error" })).toEqual({ failure: "transport", retryAfterMs: null });
    expect(classifyProfileResponse({ status: 502, errorType: "upstream_error" })).toEqual({ failure: "proxy", retryAfterMs: null });
  });

  it("does not poison account health for ordinary client/input failures", async () => {
    const { classifyProfileResponse } = await import("./profile-health.js");
    expect(classifyProfileResponse({ status: 400, errorCode: "InputTokenLimitExceeded" })).toBeNull();
    expect(classifyProfileResponse({ status: 404 })).toBeNull();
  });

  it("parses both Retry-After forms without accepting junk", async () => {
    const { parseRetryAfterMs } = await import("./profile-health.js");
    expect(parseRetryAfterMs("7", 0)).toBe(7_000);
    expect(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 4_000)).toBe(6_000);
    expect(parseRetryAfterMs("nonsense", 0)).toBeNull();
  });
});
