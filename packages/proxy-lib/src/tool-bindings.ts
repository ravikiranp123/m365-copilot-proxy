// Which tool profile each account profile serves (native tool requests only).
//
// M365 caches a native agent's tool list for an unknown time after its last use
// (more than 10 minutes: a harness that took an account 604 s after another's
// last turn still got the old list, 2026-12-24), so two harnesses with different
// tool lists on one profile's agent inside that window see each other's tools.
// Each profile is therefore free or bound to one
// tool profile (core `toolProfileOf`), with the time of its last tool traffic: a
// request routed to it, or a `/mcp` `tools/list` / `tools/call` for that tool
// profile. A binding idle for M365_TOOL_PROFILE_IDLE_MS (5 min; 60 min in
// M365_TOOL_PROFILE_NONE_FREE=wait mode) with no `tools/call` in flight is
// freed, and the profile can take any tool profile. Wait mode's default: a
// harness missed its tools 6.6 min (docs/experiments/2026-12-24-none-free-repro.md)
// and 10.1 min after another harness used the same agent.
//
// Kept in tool-bindings.json beside conversations.json, so a restart keeps them
// ({ <profile>: { toolProfile, userAgent?, at, calls } }). A call in flight
// doesn't outlive the process, so `calls` reads back as 0.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EnvLike } from "@m365-copilot/core";

/** One profile's binding. */
export interface ToolBinding {
  toolProfile: string;
  /** The user-agent of the request that bound it (for the dashboard). */
  userAgent?: string;
  /** Last tool traffic for this tool profile (epoch ms). */
  at: number;
  /** `tools/call`s in flight; a binding with one is never freed. */
  calls: number;
}

/** How a native tool request's profile was chosen. */
export type ToolRouteReason = "bound" | "reused" | "claimed";

export interface ToolRouteChoice {
  profile: string;
  reason: ToolRouteReason;
}

export interface ToolRouteRequest {
  toolProfile: string;
  /** The conversation's pinned profile, if any. */
  pinned?: string;
  /** The profiles that pass today's checks (enabled, budget), in preference order. */
  candidates: string[];
  /** A profile's load (its conversations); the least loaded bound profile is reused. */
  load: (profile: string) => number;
  userAgent?: string;
}

/** A native tool request's routing, carried to the native path inside the
 *  request (so `/mcp` traffic for its M365 conversation touches this binding). */
export interface ToolRoute {
  profile: string;
  toolProfile: string;
  /** A status line for the client: set when no profile was free for this tool profile. */
  notice?: string;
}

const routeStore = new AsyncLocalStorage<ToolRoute>();

/** Run `fn` with `route` as the request's tool route. */
export function runWithToolRoute<T>(route: ToolRoute, fn: () => T): T {
  return routeStore.run(route, fn);
}

/** The tool route of the request being served, if it is a routed native tool request. */
export function currentToolRoute(): ToolRoute | undefined {
  return routeStore.getStore();
}

const SHARE_IDLE_MS = 5 * 60_000;
const WAIT_IDLE_MS = 60 * 60_000;

/** M365_TOOL_PROFILE_NONE_FREE: "share" (default, today's routing: a turn with no
 *  free profile runs on a profile bound to another tool list, with a notice) or
 *  "wait" (it never does: it waits for a profile to free, then answers 429). */
export function noneFreeMode(env: EnvLike = process.env): "share" | "wait" {
  return env.M365_TOOL_PROFILE_NONE_FREE?.trim().toLowerCase() === "wait" ? "wait" : "share";
}

/** M365_TOOL_PROFILE_IDLE_MS; default 5 min, 60 min in "wait" mode; an
 *  unreadable value is the default. */
export function toolProfileIdleMs(env: EnvLike = process.env): number {
  const n = Number(env.M365_TOOL_PROFILE_IDLE_MS?.trim() || NaN);
  if (Number.isFinite(n) && n >= 0) return n;
  return noneFreeMode(env) === "wait" ? WAIT_IDLE_MS : SHARE_IDLE_MS;
}

/** tool-bindings.json, beside profiles.json and conversations.json. */
export function toolBindingsFile(profilesPath: string): string {
  return join(dirname(profilesPath), "tool-bindings.json");
}

/** One tool-bindings.json value as written (`calls` as of the last write); null
 *  when it isn't a binding. */
export function parseToolBinding(value: unknown): ToolBinding | null {
  if (!value || typeof value !== "object") return null;
  const { toolProfile, userAgent, at, calls } = value as { toolProfile?: unknown; userAgent?: unknown; at?: unknown; calls?: unknown };
  const ms = typeof at === "string" ? Date.parse(at) : NaN;
  if (typeof toolProfile !== "string" || !Number.isFinite(ms)) return null;
  return { toolProfile, ...(typeof userAgent === "string" ? { userAgent } : {}), at: ms, calls: typeof calls === "number" ? calls : 0 };
}

export class ToolBindings {
  private readonly file: string;
  private readonly idleMs: number;
  private readonly now: () => number;
  private readonly onEvict?: (profile: string, binding: ToolBinding, idleMs: number) => void;
  private readonly bindings = new Map<string, ToolBinding>();

  constructor(opts: {
    file: string;
    idleMs?: number;
    now?: () => number;
    onEvict?: (profile: string, binding: ToolBinding, idleMs: number) => void;
  }) {
    this.file = opts.file;
    this.idleMs = opts.idleMs ?? toolProfileIdleMs();
    this.now = opts.now ?? Date.now;
    this.onEvict = opts.onEvict;
    this.load();
  }

  /** The profile's binding, or undefined when it is free. */
  binding(profile: string): ToolBinding | undefined {
    return this.bindings.get(profile);
  }

  /** Free every binding idle past the limit with no call in flight; returns the freed profiles. */
  evictIdle(): string[] {
    const now = this.now();
    const freed: string[] = [];
    for (const [profile, b] of this.bindings) {
      if (b.calls > 0 || now - b.at < this.idleMs) continue;
      this.bindings.delete(profile);
      freed.push(profile);
      this.onEvict?.(profile, b, now - b.at);
    }
    if (freed.length > 0) this.save();
    return freed;
  }

  /**
   * The profile for a native tool request, binding a free one when needed:
   *   1. the pinned profile, while it is a candidate bound to this tool profile;
   *   2. else the least loaded candidate bound to it;
   *   3. else a free candidate (the pinned one first), which is bound to it.
   * Null when every candidate is bound to another tool profile.
   */
  choose(req: ToolRouteRequest): ToolRouteChoice | null {
    this.evictIdle();
    const { toolProfile, pinned, candidates } = req;
    if (pinned && candidates.includes(pinned) && this.bindings.get(pinned)?.toolProfile === toolProfile) {
      this.touch(pinned, toolProfile);
      return { profile: pinned, reason: "bound" };
    }
    const bound = candidates.filter((p) => this.bindings.get(p)?.toolProfile === toolProfile);
    if (bound.length > 0) {
      const profile = bound.reduce((best, p) => (req.load(p) < req.load(best) ? p : best));
      this.touch(profile, toolProfile);
      return { profile, reason: "reused" };
    }
    const free = candidates.filter((p) => !this.bindings.has(p));
    const profile = pinned && free.includes(pinned) ? pinned : free[0];
    if (!profile) return null;
    this.bindings.set(profile, { toolProfile, ...(req.userAgent ? { userAgent: req.userAgent } : {}), at: this.now(), calls: 0 });
    this.save();
    return { profile, reason: "claimed" };
  }

  /** When the first of `profiles` that is bound with no call in flight will be
   *  freed (epoch ms), or undefined when none of them will free on its own. */
  nextFreeAt(profiles: string[]): number | undefined {
    let next: number | undefined;
    for (const p of profiles) {
      const b = this.bindings.get(p);
      if (!b || b.calls > 0) continue;
      const at = b.at + this.idleMs;
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  /** Record tool traffic for `toolProfile` on `profile`; a no-op unless the
   *  profile is bound to that tool profile. */
  touch(profile: string, toolProfile: string): boolean {
    const b = this.bindings.get(profile);
    if (!b || b.toolProfile !== toolProfile) return false;
    b.at = this.now();
    this.save();
    return true;
  }

  /** A `tools/call` for `toolProfile` started on `profile`: hold the binding until it ends. */
  callStarted(profile: string, toolProfile: string): void {
    const b = this.bindings.get(profile);
    if (!b || b.toolProfile !== toolProfile) return;
    b.calls++;
    this.touch(profile, toolProfile);
  }

  /** The `tools/call` ended (answered, timed out or cancelled). */
  callEnded(profile: string, toolProfile: string): void {
    const b = this.bindings.get(profile);
    if (!b || b.toolProfile !== toolProfile) return;
    b.calls = Math.max(0, b.calls - 1);
    this.touch(profile, toolProfile);
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf-8")) as Record<string, unknown>;
      for (const [profile, value] of Object.entries(raw)) {
        // A call in flight didn't outlive the process that wrote it.
        const b = parseToolBinding(value);
        if (b) this.bindings.set(profile, { ...b, calls: 0 });
      }
    } catch {
      // A corrupt file is not fatal: every profile starts free.
    }
  }

  private save(): void {
    const out: Record<string, { toolProfile: string; userAgent?: string; at: string; calls: number }> = {};
    for (const [profile, b] of this.bindings) {
      out[profile] = { toolProfile: b.toolProfile, ...(b.userAgent ? { userAgent: b.userAgent } : {}), at: new Date(b.at).toISOString(), calls: b.calls };
    }
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
