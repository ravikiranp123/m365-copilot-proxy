import { createHash } from "node:crypto";
import type { ProfileEvent, ProfileEventLedger, ProfileMetricsSnapshot } from "./profile-events.js";
import type { ProfileHealth, ProfileFailure } from "./profile-health.js";
import type { ProfileHealthStore } from "./profile-health-store.js";
import type { ManagedThreadOwnershipStore, ManagedThreadRecord } from "./managed-thread-ownership.js";
import type { ProfileRegistry } from "./profiles.js";

export interface AdminProfileView {
  name: string;
  port: number;
  enabled: boolean;
  draining: boolean;
  proxyHealthy: boolean;
  readiness: "unknown" | "ready" | "auth-pending" | "unavailable";
  readinessCheckedAt: number | null;
  readinessStale: boolean;
  workerModels: readonly string[];
  authReady: boolean | null;
  authentication: ProfileHealth["authentication"];
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailure: ProfileFailure | null;
  consecutiveFailures: number;
  cooldownUntil: number | null;
  retryAfterMs: number | null;
  activeRequests: number;
  activeThreads: number;
  requestCount: number;
  models: readonly string[];
}

export type AdminManagedProfileView = AdminProfileView;

export interface AdminManagedConversationView {
  id: string;
  profile: string;
  model: string;
  createdAt: number;
  lastActivityAt: number;
  status: "active" | "unavailable" | "terminated";
  inFlight: boolean;
}

export type AdminConversationView = AdminManagedConversationView;

export interface AdminManagedProfileDiagnostic {
  readiness: "unknown" | "ready" | "auth-pending" | "unavailable";
  readinessCheckedAt: number | null;
  readinessStale: boolean;
  workerModels: readonly string[];
  authReady: boolean | null;
  proxyHealthy: boolean;
}


export interface AdminSnapshot {
  profiles: AdminManagedProfileView[];
  conversations: AdminConversationView[];
  metrics: ProfileMetricsSnapshot;
  events: readonly ProfileEvent[];
}

export class AdminService {
  constructor(
    private readonly registry: () => ProfileRegistry,
    private readonly health: ProfileHealthStore,
    private readonly events: ProfileEventLedger,
    private readonly managedThreads?: ManagedThreadOwnershipStore,
    private readonly managedProfileEnabled: (profile: string) => boolean = () => true,
    private readonly managedDiagnostic: (profile: string) => AdminManagedProfileDiagnostic | undefined = () => undefined,
    private readonly managedProfileDraining: (profile: string) => boolean = () => false,
  ) {}


  profiles(): AdminManagedProfileView[] {
    const registry = this.registry();
    const activeThreads = new Map<string, number>();
    for (const thread of this.managedThreads?.listAll() ?? []) {
      if (thread.state !== "closed") {
        activeThreads.set(thread.profile, (activeThreads.get(thread.profile) ?? 0) + 1);
      }
    }
    return Object.entries(registry.profiles)
      .map(([name, config]) => {
        const health = this.health.ensure(name, {
          proxyHealthy: false,
          models: config.models ?? [],
        });
        const diagnostic = this.managedDiagnostic(name);
        return {
          name,
          port: config.port,
          enabled: this.managedProfileEnabled(name) && health.enabled,
          draining: this.managedProfileDraining(name),
          proxyHealthy: diagnostic?.proxyHealthy ?? health.proxyHealthy,
          readiness: diagnostic?.readiness ?? "unknown",
          readinessCheckedAt: diagnostic?.readinessCheckedAt ?? null,
          readinessStale: diagnostic?.readinessStale ?? false,
          workerModels: [...(diagnostic?.workerModels ?? [])],
          authReady: diagnostic?.authReady ?? null,
          authentication: health.authentication,
          lastSuccessAt: health.lastSuccessAt,
          lastFailureAt: health.lastFailureAt,
          lastFailure: health.lastFailure,
          consecutiveFailures: health.consecutiveFailures,
          cooldownUntil: health.cooldownUntil,
          retryAfterMs: health.retryAfterMs,
          activeRequests: health.activeRequests,
          activeThreads: activeThreads.get(name) ?? 0,
          requestCount: health.requestCount,
          models: [...(config.models ?? health.models)],
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  conversations(): AdminConversationView[] {
    return (this.managedThreads?.listAll() ?? [])
      .map((record) => this.managedConversation(record))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  private managedConversation(record: ManagedThreadRecord): AdminManagedConversationView {
    return {
      id: createHash("sha256").update(JSON.stringify(["managed", record.threadId])).digest("hex"),
      profile: record.profile,
      model: record.model,
      createdAt: record.createdAt,
      lastActivityAt: record.updatedAt,
      status: record.state === "closed" ? "terminated" : record.state === "unavailable" ? "unavailable" : "active",
      inFlight: record.inFlight,
    };
  }

  metrics(): ProfileMetricsSnapshot {
    return this.events.snapshot();
  }

  recentEvents(): readonly ProfileEvent[] {
    return this.events.recent().map((event) => {
      if (event.type !== "request_started" || event.conversationKey === undefined) return event;
      const { conversationKey: _conversationKey, ...redacted } = event;
      return redacted;
    });
  }

  snapshot(): AdminSnapshot {
    return {
      profiles: this.profiles(),
      conversations: this.conversations(),
      metrics: this.metrics(),
      events: this.recentEvents(),
    };
  }

}
