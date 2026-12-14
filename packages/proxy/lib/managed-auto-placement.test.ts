import {
  ProfileFailurePolicy,
  ProfileHealthStore,
  ProfileScheduler,
} from "@m365-copilot/proxy-lib";
import { describe, expect, it, vi } from "vitest";
import { ManagedWorkerReadinessClient } from "./managed-readiness.js";
import {
  ManagedAutoPlacement,
  type ManagedAutoPlacementTarget,
} from "./managed-auto-placement.js";

const targets: ManagedAutoPlacementTarget[] = [
  { profile: "a", port: 4141 },
  { profile: "b", port: 4142 },
];


function fixture(options: { capacity?: number; authReady?: boolean } = {}) {
  let now = 1_000;
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const port = Number(new URL(String(input)).port);
    const target = targets.find((candidate) => candidate.port === port)!;
    return Response.json({
      profile: target.profile,
      authReady: options.authReady ?? true,
      capabilities: { backends: ["chat"], models: ["gpt-5.5"] },
    });
  });
  const readiness = new ManagedWorkerReadinessClient({
    now: () => now,
    maxAgeMs: 100,
    maxStaleMs: 10_000,
    fetcher,
  });
  const health = new ProfileHealthStore();
  const placement = new ManagedAutoPlacement({
    readiness,
    health,
    scheduler: new ProfileScheduler(),
    failurePolicy: new ProfileFailurePolicy({ rateLimitMs: 5_000 }),
    capacity: options.capacity ?? 2,
    now: () => now,
  });
  return {
    placement,
    health,
    fetcher,
    setNow(value: number) { now = value; },
  };
}

describe("ManagedAutoPlacement", () => {
  it("routes new threads around a terminal throttle until cooldown expiry", async () => {
    const f = fixture();
    const first = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(first).toMatchObject({ kind: "selected", profile: "a" });
    if (first.kind !== "selected") return;

    first.lease.begin();
    expect(first.lease.observeThrottle()).toBe(true);
    expect(f.health.get("a")?.cooldownUntil).toBe(6_000);
    first.lease.release();

    const alternate = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(alternate).toMatchObject({ kind: "selected", profile: "b" });
    if (alternate.kind !== "selected") return;
    alternate.lease.release();

    f.setNow(5_999);
    const beforeExpiry = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(beforeExpiry).toMatchObject({ kind: "selected", profile: "b" });
    if (beforeExpiry.kind !== "selected") return;
    beforeExpiry.lease.release();

    f.setNow(6_000);
    const afterExpiry = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(afterExpiry).toMatchObject({ kind: "selected", profile: "a" });
    if (afterExpiry.kind === "selected") afterExpiry.lease.release();
  });

  it("atomically rejects concurrent admission past one account's capacity", async () => {
    const f = fixture({ capacity: 1 });
    const [first, second] = await Promise.all([
      f.placement.placeNewThread({ profiles: [targets[0]], model: "gpt-5.5" }),
      f.placement.placeNewThread({ profiles: [targets[0]], model: "gpt-5.5" }),
    ]);
    const admitted = [first, second].filter((result) => result.kind === "selected");
    const rejected = [first, second].filter((result) => result.kind === "none-eligible");
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const lease = admitted[0];
    if (lease.kind !== "selected") throw new Error("Expected one admitted lease.");
    lease.lease.release();
    const afterRelease = await f.placement.placeNewThread({
      profiles: [targets[0]],
      model: "gpt-5.5",
    });
    expect(afterRelease).toMatchObject({ kind: "selected", profile: "a" });
    if (afterRelease.kind === "selected") afterRelease.lease.release();
  });

  it("rotates ties with equal active load", async () => {
    const f = fixture({ capacity: 2 });
    const first = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(first).toMatchObject({ kind: "selected", profile: "a" });
    if (first.kind !== "selected") return;
    first.lease.release();

    const second = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(second).toMatchObject({ kind: "selected", profile: "b" });
    if (second.kind === "selected") second.lease.release();
  });

  it("selects the least-active healthy account", async () => {
    const f = fixture();
    f.health.begin("a");
    f.health.begin("a");
    f.health.begin("b");

    const selected = await f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" });
    expect(selected).toMatchObject({ kind: "selected", profile: "b" });
    if (selected.kind === "selected") selected.lease.release();
    f.health.succeed("b");
  });

  it("returns no candidate while every healthy worker is in throttle cooldown", async () => {
    const f = fixture();
    for (const target of targets) {
      const result = await f.placement.placeNewThread({ profiles: [target], model: "gpt-5.5" });
      if (result.kind !== "selected") throw new Error(`Expected ${target.profile} to be admitted.`);
      result.lease.begin();
      result.lease.observeThrottle();
      result.lease.release();
    }

    await expect(f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" }))
      .resolves.toEqual({ kind: "none-eligible", retryAfterMs: null });
  });

  it("returns no candidate when every worker is auth-pending", async () => {
    const f = fixture({ authReady: false });
    await expect(f.placement.placeNewThread({ profiles: targets, model: "gpt-5.5" }))
      .resolves.toEqual({ kind: "none-eligible", retryAfterMs: null });
  });
});
