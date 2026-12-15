import {
  ProfileFailurePolicy,
  ProfileHealthStore,
  ProfileScheduler,
  profileEligibility,
  type SchedulableProfile,
} from "@m365-copilot/proxy-lib";
import {
  type ManagedWorkerReadiness,
  type ManagedWorkerReadinessTarget,
  ManagedWorkerReadinessClient,
} from "./managed-readiness.js";

export interface ManagedAutoPlacementTarget extends ManagedWorkerReadinessTarget {
}

export interface ManagedAutoPlacementOptions {
  readiness: ManagedWorkerReadinessClient;
  enabled?: (profile: string) => boolean;
  health: ProfileHealthStore;
  scheduler: ProfileScheduler;
  failurePolicy: ProfileFailurePolicy;
  /** Maximum concurrently admitted requests per account. */
  capacity: number;
  lowWatermark?: number | (() => number);
  now?: () => number;
}

export type ManagedAutoPlacementResult =
  | { kind: "selected"; profile: string; lease: ManagedAutoPlacementLease; needsWarmup?: boolean }
  | { kind: "none-eligible"; retryAfterMs: null };

/**
 * Admission for new bare-model threads and pre-dispatch handoff destinations.
 */
export class ManagedAutoPlacement {
  private readonly reservations = new Map<string, number>();
  private placementLock: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly options: ManagedAutoPlacementOptions) {
    if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) {
      throw new RangeError("Managed account capacity must be a positive integer.");
    }
    this.now = options.now ?? Date.now;
  }

  async placeNewThread(input: {
    profiles: readonly ManagedAutoPlacementTarget[];
    model: string;
    excludingAccount?: string;
  }): Promise<ManagedAutoPlacementResult> {
    const enabledProfiles = input.profiles.filter((target) => this.options.enabled?.(target.profile) ?? true);
    const observations = await Promise.all(enabledProfiles.map(async (target) => {
      this.options.health.ensure(target.profile);
      const readiness = await this.options.readiness.check(target);
      this.options.health.proxy(
        target.profile,
        readiness.status !== "unavailable" && !readiness.stale,
      );
      const models = readiness.status === "unavailable" ? [] : readiness.capabilities.models;
      return { target, readiness, health: this.options.health.observeModels(target.profile, models) };
    }));
    return this.withPlacementLock(() => {
      const admissionNow = this.now();
      const recharging = new Set<string>();
      for (const { readiness } of observations) {
        if (readiness.status === "ready" && readiness.recharge && readiness.recharge.waitMs > 0) {
          recharging.add(readiness.recharge.account);
        }
      }
      const current = observations
        .filter(({ target, readiness }) =>
          readiness.status === "ready" && this.isReadyForModel(readiness, input.model) &&
          (!readiness.recharge || !recharging.has(readiness.recharge.account)) &&
          (!input.excludingAccount || (readiness.recharge && readiness.recharge.account !== input.excludingAccount)) &&
          profileEligibility(
            { name: target.profile, health: this.options.health.get(target.profile)! },
            input.model,
            admissionNow,
          ).eligible,
        )
        .map(({ target }) => ({
          name: target.profile,
          health: this.options.health.get(target.profile)!,
        }))
        .filter(({ name, health }) =>
          health.activeRequests + (this.reservations.get(name) ?? 0) < this.options.capacity,
        );
      if (current.length === 0) return { kind: "none-eligible", retryAfterMs: null };

      const watermark = typeof this.options.lowWatermark === "function"
        ? this.options.lowWatermark()
        : (this.options.lowWatermark ?? 10);
      const hasComfortableHeadroom = observations.some(({ target, readiness }) => {
        if (readiness.status !== "ready" || !this.isReadyForModel(readiness, input.model)) return false;
        if (readiness.recharge && (readiness.recharge.waitMs > 0 || recharging.has(readiness.recharge.account))) return false;
        if (input.excludingAccount && readiness.recharge?.account === input.excludingAccount) return false;
        if (!profileEligibility({ name: target.profile, health: this.options.health.get(target.profile)! }, input.model, admissionNow).eligible) return false;
        return readiness.budget === undefined || readiness.budget.remaining > watermark;
      });

      const leastActive = Math.min(...current.map(({ name, health }) =>
        health.activeRequests + (this.reservations.get(name) ?? 0),
      ));
      const leastLoaded = current
        .filter(({ name, health }) =>
          health.activeRequests + (this.reservations.get(name) ?? 0) === leastActive,
        )
        .map(({ name, health }): SchedulableProfile => ({ name, health }));
      const selected = this.options.scheduler.select(leastLoaded, input.model, {
        now: admissionNow,
      });
      if (selected.kind !== "selected") return { kind: "none-eligible", retryAfterMs: null };

      const profile = selected.selection.profile;
      this.reservations.set(profile, (this.reservations.get(profile) ?? 0) + 1);
      return {
        kind: "selected",
        profile,
        needsWarmup: !hasComfortableHeadroom,
        lease: new ManagedAutoPlacementLease(
          profile,
          this.reservations,
          this.options.health,
          this.options.failurePolicy,
          this.now,
        ),
      };
    });
  }

  private async withPlacementLock<T>(action: () => T): Promise<T> {
    const preceding = this.placementLock;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.placementLock = promise;
    await preceding;
    try {
      return action();
    } finally {
      resolve();
    }
  }

  private isReadyForModel(
    readiness: Extract<ManagedWorkerReadiness, { status: "ready" | "auth-pending" }>,
    model: string,
  ): boolean {
    if (readiness.status !== "ready" || readiness.stale || !readiness.authReady) return false;
    if (!readiness.capabilities.backends.includes("chat") || !readiness.capabilities.models.includes(model)) {
      return false;
    }
    return true;
  }
}

/**
 * Admission lease for one selected account. The route calls begin() instead of
 * health.begin() when dispatch starts, then always calls release() in finally.
 * Other terminal health observations remain responsible for decrementing
 * activeRequests. On a throttle, call observeThrottle() instead of health.fail()
 * for that same response; it applies the shared policy cooldown without retrying
 * or moving the thread.
 */
export class ManagedAutoPlacementLease {
  private released = false;
  private begun = false;
  private throttleObserved = false;

  constructor(
    readonly profile: string,
    private readonly reservations: Map<string, number>,
    private readonly health: ProfileHealthStore,
    private readonly failurePolicy: ProfileFailurePolicy,
    private readonly now: () => number,
  ) {}

  /** Transfer the pending admission into ProfileHealthStore.activeRequests. */
  begin(): void {
    if (this.released) throw new Error("Cannot begin a released managed placement lease.");
    if (this.begun) return;
    this.begun = true;
    this.decrementReservation();
    this.health.begin(this.profile);
  }

  /** Apply a terminal throttle using the shared failure classification policy. */
  observeThrottle(retryAfterMs?: number | null): boolean {
    if (!this.begun || this.released) {
      throw new Error("A terminal throttle requires an active managed placement lease.");
    }
    if (this.throttleObserved) return false;
    this.throttleObserved = true;
    this.health.fail(
      this.profile,
      this.failurePolicy.observation("rate_limited", retryAfterMs),
      this.now(),
    );
    return true;
  }

  /** Release pending capacity; safe to call more than once. */
  release(): void {
    if (this.released) return;
    this.released = true;
    if (!this.begun) this.decrementReservation();
  }

  private decrementReservation(): void {
    const current = this.reservations.get(this.profile) ?? 0;
    if (current <= 1) this.reservations.delete(this.profile);
    else this.reservations.set(this.profile, current - 1);
  }
}
