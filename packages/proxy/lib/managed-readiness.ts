import { MANAGED_WORKER_HEADERS } from "./managed-worker-transport.js";

export const MANAGED_WORKER_READINESS_PATH = "/_internal/readiness";
export const DEFAULT_READINESS_TIMEOUT_MS = 1_000;
export const DEFAULT_READINESS_MAX_AGE_MS = 1_000;
export const DEFAULT_READINESS_MAX_STALE_MS = 10_000;

export interface ManagedWorkerReadinessTarget {
  profile: string;
  port: number;
}

export interface ManagedWorkerCapabilities {
  backends: string[];
  models: string[];
}

interface WorkerRecharge {
  account: string;
  waitMs: number;
}

export interface WorkerBudget {
  remaining: number;
  capacity: number;
  reserve: number;
}

export type ManagedWorkerReadiness =
  | {
      profile: string;
      status: "ready" | "auth-pending";
      authReady: boolean;
      capabilities: ManagedWorkerCapabilities;
      recharge?: WorkerRecharge;
      budget?: WorkerBudget;
      checkedAt: number;
      stale: boolean;
    }
  | { profile: string; status: "unavailable" };

interface WorkerReadinessPayload {
  profile: string;
  authReady: boolean;
  capabilities: ManagedWorkerCapabilities;
  recharge?: WorkerRecharge;
  budget?: WorkerBudget;
}

export interface ManagedWorkerReadinessOptions {
  timeoutMs?: number;
  maxAgeMs?: number;
  maxStaleMs?: number;
  now?: () => number;
  fetcher?: typeof fetch;
}

function targetKey(target: ManagedWorkerReadinessTarget): string {
  return `${target.profile}\0${target.port}`;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parsePayload(value: unknown, expectedProfile: string): WorkerReadinessPayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      !("profile" in value) || !("authReady" in value) || !("capabilities" in value)) return undefined;
  const capabilities = value.capabilities;
  if (value.profile !== expectedProfile || typeof value.authReady !== "boolean" ||
      typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities) ||
      !("backends" in capabilities) || !("models" in capabilities) ||
      !isStringArray(capabilities.backends) || !isStringArray(capabilities.models)) return undefined;
  const rawRecharge = "recharge" in value ? value.recharge : undefined;
  let recharge: WorkerRecharge | undefined;
  if (rawRecharge !== undefined) {
    if (typeof rawRecharge !== "object" || rawRecharge === null ||
        !("account" in rawRecharge) || typeof rawRecharge.account !== "string" || !/^[a-f0-9]{64}$/.test(rawRecharge.account) ||
        !("waitMs" in rawRecharge) || typeof rawRecharge.waitMs !== "number" || !Number.isSafeInteger(rawRecharge.waitMs) || rawRecharge.waitMs < 0) return undefined;
    recharge = { account: rawRecharge.account, waitMs: rawRecharge.waitMs };
  }
  const rawBudget = "budget" in value ? value.budget : undefined;
  let budget: WorkerBudget | undefined;
  if (rawBudget !== undefined) {
    if (typeof rawBudget !== "object" || rawBudget === null ||
        !("remaining" in rawBudget) || typeof rawBudget.remaining !== "number" || !Number.isSafeInteger(rawBudget.remaining) || rawBudget.remaining < 0 ||
        !("capacity" in rawBudget) || typeof rawBudget.capacity !== "number" || !Number.isSafeInteger(rawBudget.capacity) || rawBudget.capacity < 1 ||
        !("reserve" in rawBudget) || typeof rawBudget.reserve !== "number" || !Number.isSafeInteger(rawBudget.reserve) || rawBudget.reserve < 0) return undefined;
    budget = { remaining: rawBudget.remaining, capacity: rawBudget.capacity, reserve: rawBudget.reserve };
  }
  return {
    profile: expectedProfile,
    ...(recharge ? { recharge } : {}),
    ...(budget ? { budget } : {}),
    authReady: value.authReady,
    capabilities: { backends: capabilities.backends, models: capabilities.models },
  };
}

/** Bounded readiness checks for loopback managed workers. */
export class ManagedWorkerReadinessClient {
  private readonly cache = new Map<string, ManagedWorkerReadiness>();
  private readonly inflight = new Map<string, Promise<ManagedWorkerReadiness>>();
  private readonly timeoutMs: number;
  private readonly maxAgeMs: number;
  private readonly maxStaleMs: number;
  private readonly now: () => number;
  private readonly fetcher: typeof fetch;

  constructor(options: ManagedWorkerReadinessOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_READINESS_MAX_AGE_MS;
    this.maxStaleMs = options.maxStaleMs ?? DEFAULT_READINESS_MAX_STALE_MS;
    this.now = options.now ?? Date.now;
    this.fetcher = options.fetcher ?? fetch;
    if (![this.timeoutMs, this.maxAgeMs, this.maxStaleMs].every(Number.isFinite) ||
        this.timeoutMs <= 0 || this.maxAgeMs < 0 || this.maxStaleMs < this.maxAgeMs) {
      throw new RangeError("Readiness timeout and staleness bounds are invalid.");
    }
  }

  /** Return a fresh cached result, or join/start one bounded probe. */
  check(target: ManagedWorkerReadinessTarget): Promise<ManagedWorkerReadiness> {
    const key = targetKey(target);
    const cached = this.cache.get(key);
    if (cached && cached.status !== "unavailable" && this.now() - cached.checkedAt <= this.maxAgeMs) {
      return Promise.resolve(cached);
    }
    return this.refresh(target);
  }

  /** Force a probe; concurrent refreshes for this worker share the same request. */
  refresh(target: ManagedWorkerReadinessTarget): Promise<ManagedWorkerReadiness> {
    const key = targetKey(target);
    const existing = this.inflight.get(key);
    if (existing) return existing;

    const refresh = this.probe(target, key).finally(() => {
      if (this.inflight.get(key) === refresh) this.inflight.delete(key);
    });
    this.inflight.set(key, refresh);
    return refresh;
  }

  private async probe(target: ManagedWorkerReadinessTarget, key: string): Promise<ManagedWorkerReadiness> {
    const controller = new AbortController();
    const timeout = Promise.withResolvers<Response>();
    const timer = setTimeout(() => {
      controller.abort();
      timeout.reject(new Error("Managed worker readiness probe timed out."));
    }, this.timeoutMs);

    try {
      const headers = new Headers({ [MANAGED_WORKER_HEADERS.profile]: target.profile });
      const probe = async (): Promise<ManagedWorkerReadiness> => {
        const response = await this.fetcher(`http://127.0.0.1:${target.port}${MANAGED_WORKER_READINESS_PATH}`, {
          method: "GET",
          headers,
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok || response.redirected) throw new Error("Managed worker readiness probe failed.");
        const payload = parsePayload(await response.json(), target.profile);
        if (!payload) throw new Error("Managed worker readiness response is malformed.");
        return {
          ...payload,
          status: payload.authReady ? "ready" : "auth-pending",
          checkedAt: this.now(),
          stale: false,
        };
      };
      const result = await Promise.race([probe(), timeout.promise.then(() => {
        throw new Error("Managed worker readiness probe timed out.");
      })]);
      this.cache.set(key, result);
      return result;
    } catch {
      const cached = this.cache.get(key);
      if (cached && cached.status !== "unavailable" && this.now() - cached.checkedAt <= this.maxStaleMs) {
        return { ...cached, stale: true };
      }
      return { profile: target.profile, status: "unavailable" };
    } finally {
      clearTimeout(timer);
    }
  }
}

const managedWorkerReadiness = new ManagedWorkerReadinessClient();

/** Coordinator-facing readiness API; performs only loopback GETs. */
export function checkManagedWorkerReadiness(target: ManagedWorkerReadinessTarget): Promise<ManagedWorkerReadiness> {
  return managedWorkerReadiness.check(target);
}

/** Force a coalesced bounded readiness refresh for a configured worker. */
export function refreshManagedWorkerReadiness(target: ManagedWorkerReadinessTarget): Promise<ManagedWorkerReadiness> {
  return managedWorkerReadiness.refresh(target);
}
