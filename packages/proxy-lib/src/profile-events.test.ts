import { describe, expect, it } from "vitest";
import { ProfileEventLedger } from "./profile-events.js";

describe("ProfileEventLedger", () => {
  it("reconciles requests, terminal outcomes and per-profile counts", () => {
    const l = new ProfileEventLedger();
    l.record({ type: "request_started", at: 100, requestId: "r1", profile: "p1", conversationKey: "c1", model: "gpt-5.5" });
    l.record({ type: "request_started", at: 110, requestId: "r2", profile: "p2", conversationKey: "c2", model: "gpt-5.5" });
    l.record({ type: "request_succeeded", at: 200, requestId: "r1" });
    l.record({ type: "request_failed", at: 260, requestId: "r2", failure: "rate_limited" });

    expect(l.snapshot()).toMatchObject({
      requests: 2,
      successes: 1,
      errors: 1,
      failures: { rate_limited: 1 },
      requestsByProfile: { p1: 1, p2: 1 },
      activeRequests: 0,
      activeConversations: 0,
    });
  });

  it("records first meaningful output once and computes nearest-rank percentiles", () => {
    const l = new ProfileEventLedger();
    for (let i = 1; i <= 20; i++) {
      const id = `r${i}`;
      l.record({ type: "request_started", at: 0, requestId: id, profile: "p", model: "gpt" });
      l.record({ type: "first_output", at: i * 10, requestId: id });
      l.record({ type: "first_output", at: i * 20, requestId: id }); // ignored
      l.record({ type: "request_succeeded", at: i * 100, requestId: id });
    }
    expect(l.snapshot().ttfbMs).toEqual({ p50: 100, p95: 190 });
    expect(l.snapshot().latencyMs).toEqual({ p50: 1000, p95: 1900 });
  });

  it("accepts exactly one terminal outcome per request", () => {
    const l = new ProfileEventLedger();
    l.record({ type: "request_started", at: 0, requestId: "r", profile: "p", model: "gpt" });
    l.record({ type: "request_failed", at: 10, requestId: "r", failure: "transport" });
    l.record({ type: "request_succeeded", at: 20, requestId: "r" });
    expect(l.snapshot()).toMatchObject({ successes: 0, errors: 1 });
    expect(l.recent().filter((e) => e.type === "request_succeeded")).toHaveLength(0);
  });

  it("tracks selection/failover without accepting secrets in its event schema", () => {
    const l = new ProfileEventLedger();
    l.record({ type: "profile_selected", at: 1, requestId: "r", profile: "p1", reason: "scheduled" });
    l.record({ type: "failover", at: 2, requestId: "r", fromProfile: "p1", toProfile: "p2", failure: "first_token_timeout" });
    expect(l.snapshot().failovers).toBe(1);
    expect(JSON.stringify(l.recent())).not.toMatch(/api.?key|authorization|bearer|credential|secret/i);
  });

  it("bounds retained event history", () => {
    const l = new ProfileEventLedger(3);
    for (let i = 0; i < 5; i++) {
      l.record({ type: "profile_selected", at: i, requestId: `r${i}`, profile: "p", reason: "scheduled" });
    }
    expect(l.recent().map((e) => e.requestId)).toEqual(["r2", "r3", "r4"]);
  });
});
