import { describe, expect, it } from "vitest";
import { initialProfileHealth, noteProfileFailure } from "./profile-health.js";
import {
  ProfileScheduler,
  profileEligibility,
  type SchedulableProfile,
} from "./profile-scheduler.js";

function p(
  name: string,
  overrides: Partial<ReturnType<typeof initialProfileHealth>> = {},
): SchedulableProfile {
  return {
    name,
    health: {
      ...initialProfileHealth({
        enabled: true,
        proxyHealthy: true,
        models: ["gpt-5.5"],
      }),
      authentication: "healthy",
      ...overrides,
    },
  };
}

describe("profile eligibility", () => {
  it("requires enabled state, proxy/account health, no cooldown and model capability", () => {
    expect(profileEligibility(p("a"), "gpt-5.5", 1_000)).toEqual({ eligible: true });
    expect(profileEligibility(p("a", { enabled: false }), "gpt-5.5", 1_000))
      .toEqual({ eligible: false, reason: "disabled" });
    expect(profileEligibility(p("a", { proxyHealthy: false }), "gpt-5.5", 1_000))
      .toEqual({ eligible: false, reason: "proxy_unhealthy" });
    expect(profileEligibility(p("a", { authentication: "expired" }), "gpt-5.5", 1_000))
      .toEqual({ eligible: false, reason: "auth_unhealthy" });
    expect(profileEligibility(p("a"), "claude-opus", 1_000))
      .toEqual({ eligible: false, reason: "model_unavailable" });

    const cooling = {
      name: "a",
      health: noteProfileFailure(
        { ...p("a").health, activeRequests: 1 },
        { failure: "rate_limited", cooldownMs: 10_000 },
        1_000,
      ),
    };
    expect(profileEligibility(cooling, "gpt-5.5", 5_000))
      .toEqual({ eligible: false, reason: "cooldown" });
    expect(profileEligibility(cooling, "gpt-5.5", 11_000))
      .toEqual({ eligible: true });
  });

  it("treats an empty model list as capability not yet restricted", () => {
    expect(profileEligibility(p("a", { models: [] }), "new-model", 1_000))
      .toEqual({ eligible: true });
  });
});

describe("ProfileScheduler", () => {
  it("honors an eligible explicit profile", () => {
    const scheduler = new ProfileScheduler();
    expect(scheduler.select([p("a"), p("b")], "gpt-5.5", { explicitProfile: "b" }))
      .toEqual({ kind: "selected", selection: { profile: "b", reason: "explicit" } });
  });

  it("does not silently substitute for an explicit but unhealthy profile", () => {
    const scheduler = new ProfileScheduler();
    expect(scheduler.select(
      [p("a", { proxyHealthy: false }), p("b")],
      "gpt-5.5",
      { explicitProfile: "a" },
    )).toEqual({
      kind: "explicit-not-eligible",
      profile: "a",
      reason: "proxy_unhealthy",
    });
  });

  it("cycles deterministically among eligible profiles", () => {
    const scheduler = new ProfileScheduler();
    const profiles = [p("b"), p("a"), p("c")];
    const selected = Array.from({ length: 7 }, () => {
      const result = scheduler.select(profiles, "gpt-5.5");
      if (result.kind !== "selected") throw new Error(result.kind);
      return result.selection.profile;
    });
    expect(selected).toEqual(["a", "b", "c", "a", "b", "c", "a"]);
  });

  it("filters cooling profiles before fairness", () => {
    const scheduler = new ProfileScheduler();
    const cooling = {
      name: "a",
      health: noteProfileFailure(
        { ...p("a").health, activeRequests: 1 },
        { failure: "rate_limited", cooldownMs: 10_000 },
        1_000,
      ),
    };
    expect(scheduler.select([cooling, p("b"), p("c")], "gpt-5.5", { now: 2_000 }))
      .toEqual({ kind: "selected", selection: { profile: "b", reason: "scheduled" } });
  });

  it("returns no eligible profile instead of weakening constraints", () => {
    const scheduler = new ProfileScheduler();
    expect(scheduler.select(
      [p("a", { enabled: false }), p("secret", { proxyHealthy: false })],
      "gpt-5.5",
    )).toEqual({ kind: "none-eligible" });
  });
});
