import type { ProfileFailure } from "./profile-health.js";

export type ProfileEvent =
  | {
      type: "request_started";
      at: number;
      requestId: string;
      profile: string;
      conversationKey?: string;
      model: string;
    }
  | {
      type: "first_output";
      at: number;
      requestId: string;
    }
  | {
      type: "request_succeeded";
      at: number;
      requestId: string;
    }
  | {
      type: "request_failed";
      at: number;
      requestId: string;
      failure: ProfileFailure;
    }
  | {
      type: "profile_selected";
      at: number;
      requestId: string;
      profile: string;
      reason: "explicit" | "scheduled" | "owned";
    }
  | {
      type: "failover";
      at: number;
      requestId: string;
      fromProfile: string;
      toProfile: string;
      failure: ProfileFailure;
    };

export interface ProfileMetricsSnapshot {
  requests: number;
  successes: number;
  errors: number;
  failures: Partial<Record<ProfileFailure, number>>;
  requestsByProfile: Record<string, number>;
  activeRequests: number;
  activeConversations: number;
  failovers: number;
  ttfbMs: { p50: number | null; p95: number | null };
  latencyMs: { p50: number | null; p95: number | null };
}

interface RequestTiming {
  startedAt: number;
  profile: string;
  conversationKey?: string;
  firstOutputAt?: number;
  terminal: boolean;
}

export class ProfileEventLedger {
  private readonly events: ProfileEvent[] = [];
  private readonly requests = new Map<string, RequestTiming>();
  private readonly ttfb: number[] = [];
  private readonly latency: number[] = [];
  private readonly maxEvents: number;

  constructor(maxEvents = 10_000) {
    this.maxEvents = Math.max(1, Math.floor(maxEvents));
  }

  record(event: ProfileEvent): void {
    const timing = this.requests.get(event.requestId);

    if (event.type === "request_started") {
      if (timing) return; // idempotent start
      this.requests.set(event.requestId, {
        startedAt: event.at,
        profile: event.profile,
        conversationKey: event.conversationKey,
        terminal: false,
      });
    } else if (event.type === "first_output") {
      if (timing && timing.firstOutputAt === undefined && !timing.terminal) {
        timing.firstOutputAt = event.at;
        this.ttfb.push(Math.max(0, event.at - timing.startedAt));
      }
    } else if (event.type === "request_succeeded" || event.type === "request_failed") {
      if (!timing || timing.terminal) return; // exactly one terminal event
      timing.terminal = true;
      this.latency.push(Math.max(0, event.at - timing.startedAt));
    }

    this.events.push(Object.freeze({ ...event }));
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  recent(): readonly ProfileEvent[] {
    return this.events.map((event) => ({ ...event }));
  }

  snapshot(): ProfileMetricsSnapshot {
    let requests = 0;
    let successes = 0;
    let errors = 0;
    let failovers = 0;
    const failures: Partial<Record<ProfileFailure, number>> = {};
    const requestsByProfile: Record<string, number> = {};

    for (const event of this.events) {
      switch (event.type) {
        case "request_started":
          requests++;
          requestsByProfile[event.profile] = (requestsByProfile[event.profile] ?? 0) + 1;
          break;
        case "request_succeeded":
          successes++;
          break;
        case "request_failed":
          errors++;
          failures[event.failure] = (failures[event.failure] ?? 0) + 1;
          break;
        case "failover":
          failovers++;
          break;
      }
    }

    const activeRequests = [...this.requests.values()].filter((r) => !r.terminal).length;
    const activeConversations = new Set(
      [...this.requests.values()]
        .filter((r) => !r.terminal && r.conversationKey)
        .map((r) => r.conversationKey!),
    ).size;

    return {
      requests,
      successes,
      errors,
      failures,
      requestsByProfile,
      activeRequests,
      activeConversations,
      failovers,
      ttfbMs: percentilePair(this.ttfb),
      latencyMs: percentilePair(this.latency),
    };
  }
}

function percentilePair(values: readonly number[]): { p50: number | null; p95: number | null } {
  if (values.length === 0) return { p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: nearestRank(sorted, 0.50),
    p95: nearestRank(sorted, 0.95),
  };
}

function nearestRank(sorted: readonly number[], q: number): number {
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}
