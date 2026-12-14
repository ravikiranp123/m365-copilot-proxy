import { describe, expect, it } from "vitest";
import { AdminService } from "./admin.js";
import { ProfileEventLedger } from "./profile-events.js";
import { ProfileHealthStore } from "./profile-health-store.js";
import { ManagedThreadOwnershipStore } from "./managed-thread-ownership.js";
import type { ProfileRegistry } from "./profiles.js";

function setup() {
  const registry: ProfileRegistry = {
    profiles: {
      b: {
        port: 4142,
        dataDir: "/secret/b",
        env: { M365_AGENT_ID: "T_secret" },
        notes: "secondary",
      },
      a: { port: 4141, models: ["gpt-5.5"] },
    },
  };
  const health = new ProfileHealthStore();
  const events = new ProfileEventLedger();
  const admin = new AdminService(() => registry, health, events);
  return { registry, health, events, admin };
}

describe("AdminService", () => {
  it("returns operational profile state without credential paths or env", () => {
    const { admin } = setup();
    const profiles = admin.profiles();
    expect(profiles.map((p) => p.name)).toEqual(["a", "b"]);
    expect(profiles[0]).toMatchObject({ name: "a", port: 4141, models: ["gpt-5.5"] });
    const json = JSON.stringify(profiles);
    expect(json).not.toContain("/secret/b");
    expect(json).not.toContain("T_secret");
    expect(json).not.toContain('"env"');
    expect(json).not.toContain("dataDir");
  });

  it("reports health and cooldown without exposing profile secrets", () => {
    const { admin, health } = setup();
    health.ensure("a", { proxyHealthy: true });
    health.begin("a");
    health.fail("a", { failure: "rate_limited", retryAfterMs: 30_000 }, 1_000);
    expect(admin.profiles()[0]).toMatchObject({
      lastFailure: "rate_limited",
      cooldownUntil: 31_000,
      retryAfterMs: 30_000,
    });
  });


  it("lists managed ownership by opaque thread-only ID without caller or upstream identity", () => {
    const { registry, health, events } = setup();
    const managed = ManagedThreadOwnershipStore.open(`/tmp/m365-admin-test-${process.pid}-${Date.now()}/threads.json`);
    managed.reserve({ threadId: "thread-1", profile: "a", backend: "chat", model: "gpt-5.5" });
    managed.setUpstreamDescriptor("thread-1", { sessionId: "session-1", conversationId: "upstream-1" });
    managed.beginDispatch("thread-1");
    managed.completeTurn("thread-1");
    const admin = new AdminService(() => registry, health, events, managed);
    const conversation = admin.conversations()[0]!;
    expect(conversation).toMatchObject({ profile: "a", status: "active", inFlight: false });
    expect(conversation.id).toBe(admin.conversations()[0]!.id);
    expect(JSON.stringify(conversation)).not.toMatch(/thread-1|session-1|upstream-1|callerId/);
    expect(admin.profiles()[0]).toMatchObject({ activeThreads: 1 });
    managed.shutdown();
  });

  it("reports in-flight managed turns without revealing their thread identity", () => {
    const { registry, health, events } = setup();
    const managed = ManagedThreadOwnershipStore.open(`/tmp/m365-admin-inflight-${process.pid}-${Date.now()}/threads.json`);
    managed.reserve({ threadId: "active-turn", profile: "a", backend: "chat", model: "gpt-5.5" });
    const admin = new AdminService(() => registry, health, events, managed);
    const conversation = admin.conversations()[0]!;
    expect(conversation).toMatchObject({ status: "active", inFlight: true });
    expect(JSON.stringify(conversation)).not.toContain("active-turn");
    managed.shutdown();
  });

  it("counts active managed threads from the ownership ledger independently of diagnostics", () => {
    const { registry, health, events } = setup();
    const managed = ManagedThreadOwnershipStore.open(`/tmp/m365-admin-count-${process.pid}-${Date.now()}/threads.json`);
    managed.reserve({ threadId: "active-thread", profile: "a", backend: "chat", model: "gpt-5.5" });
    const admin = new AdminService(() => registry, health, events, managed);

    expect(admin.profiles()[0]).toMatchObject({ activeThreads: 1 });
    managed.markUnavailable("active-thread");
    managed.close("active-thread");
    expect(admin.profiles()[0]).toMatchObject({ activeThreads: 0 });
    managed.shutdown();
  });

  it("reports volatile draining state independently of cached worker diagnostics", () => {
    const { registry, health, events } = setup();
    let draining = false;
    const diagnostic = () => ({
      readiness: "ready" as const,
      readinessCheckedAt: 123,
      readinessStale: false,
      workerModels: ["gpt-5.5"],
      authReady: true,
      proxyHealthy: true,
    });
    const admin = new AdminService(
      () => registry,
      health,
      events,
      undefined,
      undefined,
      diagnostic,
      () => draining,
    );

    expect(admin.profiles()[0]).toMatchObject({ draining: false, readiness: "ready" });
    draining = true;
    expect(admin.profiles()[0]).toMatchObject({ draining: true, readiness: "ready" });
  });


  it("does not block an already-owned managed thread when its profile is disabled", () => {
    const { registry, health, events } = setup();
    const managed = ManagedThreadOwnershipStore.open(`/tmp/m365-admin-disabled-${process.pid}-${Date.now()}/threads.json`);
    managed.reserve({ threadId: "existing", profile: "a", backend: "chat", model: "gpt-5.5" });
    managed.setUpstreamDescriptor("existing", { sessionId: "s", conversationId: "c" });
    managed.beginDispatch("existing");
    managed.completeTurn("existing");
    const enabled = new Set<string>();
    const admin = new AdminService(
      () => registry,
      health,
      events,
      managed,
      (profile) => enabled.has(profile),
    );
    expect(admin.profiles()[0]).toMatchObject({ enabled: false, activeThreads: 1 });
    const existing = managed.lookup("existing")!;
    expect(existing).toMatchObject({ state: "bound", profile: "a" });
    managed.shutdown();
  });

  it("counts unavailable managed threads as active until closed", () => {
    const { registry, health, events } = setup();
    const managed = ManagedThreadOwnershipStore.open(`/tmp/m365-admin-unavailable-${process.pid}-${Date.now()}/threads.json`);
    managed.reserve({ threadId: "unavailable-thread", profile: "a", backend: "chat", model: "gpt-5.5" });
    managed.markUnavailable("unavailable-thread");
    const admin = new AdminService(() => registry, health, events, managed);

    expect(admin.profiles()[0]).toMatchObject({ activeThreads: 1 });
    const conversation = admin.conversations()[0]!;
    expect(conversation).toMatchObject({ status: "unavailable", inFlight: false });
    managed.close("unavailable-thread");
    expect(admin.profiles()[0]).toMatchObject({ activeThreads: 0 });
    expect(admin.conversations()[0]).toMatchObject({ status: "terminated" });
    managed.shutdown();
  });

  it("omits chat-only conversation metadata in all lifecycle states", () => {
    const { admin, events } = setup();
    events.record({
      type: "request_started",
      at: 1,
      requestId: "r1",
      profile: "a",
      conversationKey: "sensitive-thread-token",
      model: "gpt-5.5",
    });
    events.record({ type: "request_succeeded", at: 11, requestId: "r1" });
    events.record({ type: "request_failed", at: 12, requestId: "r1", failure: "transport" });
    events.record({ type: "profile_selected", at: 13, requestId: "selection-only", profile: "a", reason: "explicit" });

    const serialized = JSON.stringify(admin.recentEvents());
    expect(serialized).not.toContain("conversationKey");
    expect(serialized).not.toContain("sensitive-thread-token");
  });

  it("exposes metrics and bounded typed events", () => {
    const { admin, events } = setup();
    events.record({
      type: "request_started",
      at: 1,
      requestId: "r1",
      profile: "a",
      conversationKey: "session-1",
      model: "gpt-5.5",
    });
    events.record({ type: "request_succeeded", at: 11, requestId: "r1" });
    expect(admin.metrics()).toMatchObject({ requests: 1, successes: 1 });
    expect(admin.recentEvents()).toHaveLength(2);
    expect(JSON.stringify(admin.recentEvents())).not.toContain("session-1");
  });
});
