import { describe, expect, it } from "vitest";
import { ProfileHealthStore } from "./profile-health-store.js";

describe("ProfileHealthStore", () => {
  it("keeps health isolated by profile", () => {
    const store = new ProfileHealthStore();
    store.ensure("a", { proxyHealthy: true, models: ["gpt-5.5"] });
    store.ensure("b", { proxyHealthy: true, models: ["claude-sonnet"] });
    store.begin("a");
    store.fail("a", { failure: "rate_limited", cooldownMs: 5_000 }, 1_000);

    expect(store.get("a")).toMatchObject({
      lastFailure: "rate_limited",
      cooldownUntil: 6_000,
      activeRequests: 0,
    });
    expect(store.get("b")).toMatchObject({
      lastFailure: null,
      cooldownUntil: null,
      activeRequests: 0,
    });
  });

  it("tracks proxy liveness independently and updates model observations", () => {
    const store = new ProfileHealthStore();
    store.ensure("a");
    store.proxy("a", true);
    store.observeModels("a", ["gpt-5.5", "claude-sonnet"]);
    expect(store.get("a")).toMatchObject({
      proxyHealthy: true,
      models: ["gpt-5.5", "claude-sonnet"],
    });

    store.begin("a");
    store.fail("a", { failure: "auth_expired" }, 10);
    expect(store.get("a")).toMatchObject({
      proxyHealthy: true,
      authentication: "expired",
    });
  });

  it("returns snapshots that cannot mutate the store map", () => {
    const store = new ProfileHealthStore();
    store.ensure("a", { proxyHealthy: true });
    const snapshot = store.snapshot() as Map<string, unknown>;
    snapshot.delete("a");
    expect(store.get("a")).toBeDefined();
  });
});
