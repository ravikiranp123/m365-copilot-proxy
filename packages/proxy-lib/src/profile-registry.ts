// In-process multi-profile routing (M365_PROFILES=1).
//
// A profile is a set of files under `~/.config/opencode-m365/profiles/<name>/`
// (account-scope.ts). This registry decides which profile serves each
// conversation and runs the existing handler inside that profile's account
// scope. Off (M365_PROFILES unset) nothing here is constructed and the proxy is
// the single-account proxy it has always been.
//
// Two JSON files, both in the config dir (or beside M365_PROFILES_FILE):
//   profiles.json       { default, profiles: { <name>: { enabled, nativeMcpAgentId? } } }
//   conversations.json  { <conversationKey>: { profile, at } }
// The conversation map is sticky: it is written on every assignment and move
// and read at startup, so a conversation keeps its profile across restarts.
// `at` is the conversation's last request (written at most once a minute while
// it is active); a pin idle longer than M365_CONVERSATION_TTL_HOURS (the session
// pool's TTL, 24 h by default) is dropped on the next write, so the map stays
// bounded. A plain `<profileName>` value (the old format) still reads.
// profiles.json is reloaded when its mtime changes, so `pnpm profiles …` edits
// take effect without a restart.

import { existsSync, readFileSync, writeFileSync, renameSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DAILY_TURN_LIMIT_KEY,
  activePriorityAccessExhaustion,
  configDir,
  envFlag,
  meteredBudgetOf,
  profileAccount,
  runInAccount,
  type AccountScope,
  type EnvLike,
} from "@m365-copilot/core";
import { conversationTtlMs } from "./conversation-ttl.js";

/** One profile's settings in profiles.json. */
export interface ProfileEntry {
  enabled: boolean;
  /** This profile's own native-MCP agent id, when it has installed a harness. */
  nativeMcpAgentId?: string;
}

/** profiles.json on disk. */
export interface ProfilesConfig {
  default: string;
  profiles: Record<string, ProfileEntry>;
}

const DEFAULT_PROFILE = "default";

/** A conversation's pin: its profile and its last request (epoch ms). */
interface Pin {
  profile: string;
  at: number;
}

/** How often a pin's `at` is written while its conversation stays active. */
const PIN_TOUCH_WRITE_MS = 60_000;

/** One conversations.json value in either format; `at` undefined for the old
 *  plain-string one. Null when it isn't a pin. */
export function parsePin(value: unknown): { profile: string; at?: number } | null {
  if (typeof value === "string") return { profile: value };
  if (!value || typeof value !== "object") return null;
  const { profile, at } = value as { profile?: unknown; at?: unknown };
  if (typeof profile !== "string") return null;
  const ms = typeof at === "string" ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? { profile, at: ms } : { profile };
}

/** Set by the handler on a priority-access 429 returned whole, before any byte
 *  streams to the client (non-stream path). `withProfile` reads it to replay the
 *  refused turn on another profile; a streaming turn never carries it. */
export const PRIORITY_ACCESS_EXHAUSTED_HEADER = "x-m365-priority-access-exhausted";

/** Whether the profile layer is on. */
export function profilesEnabled(env: EnvLike = process.env): boolean {
  return envFlag("M365_PROFILES", false, env);
}

/** Path to profiles.json: M365_PROFILES_FILE, else <config>/profiles.json. */
export function profilesFile(env: EnvLike = process.env): string {
  return env.M365_PROFILES_FILE || join(configDir(), "profiles.json");
}

export function conversationsFile(profilesPath: string): string {
  return join(dirname(profilesPath), "conversations.json");
}

/** Read profiles.json; a normalised empty config when it is absent or unreadable. */
export function loadProfilesConfig(path: string): ProfilesConfig {
  const empty: ProfilesConfig = { default: DEFAULT_PROFILE, profiles: {} };
  if (!existsSync(path)) return empty;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<ProfilesConfig>;
    const profiles: Record<string, ProfileEntry> = {};
    for (const [name, entry] of Object.entries(raw.profiles ?? {})) {
      profiles[name] = {
        enabled: (entry as ProfileEntry)?.enabled !== false,
        nativeMcpAgentId: (entry as ProfileEntry)?.nativeMcpAgentId?.trim() || undefined,
      };
    }
    return { default: typeof raw.default === "string" && raw.default ? raw.default : DEFAULT_PROFILE, profiles };
  } catch {
    return empty;
  }
}

/** Write profiles.json atomically, private. */
export function saveProfilesConfig(path: string, config: ProfilesConfig): void {
  writeJsonPrivate(path, config);
}

function writeJsonPrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Where a routed request lands. */
export interface RoutedProfile {
  /** The profile name serving this request. */
  name: string;
  /** The model id with any `<profile>/` prefix stripped. */
  model: string;
  /** The account scope to run the handler inside. */
  scope: AccountScope;
}

export class ProfileRegistry {
  private readonly path: string;
  private readonly convPath: string;
  private config: ProfilesConfig = { default: DEFAULT_PROFILE, profiles: {} };
  private conversations = new Map<string, Pin>();
  private mtimeMs = -1;
  private convMtimeMs = -1;
  /** When conversations.json was last written by this registry (epoch ms). */
  private convSavedAt = 0;

  constructor(opts: { profilesFile?: string } = {}) {
    this.path = opts.profilesFile ?? profilesFile();
    this.convPath = conversationsFile(this.path);
    this.reloadProfiles();
    this.loadConversations();
  }

  /** The default profile name. */
  get defaultProfile(): string {
    return this.config.default;
  }

  /** Whether `name` is a profile listed in profiles.json (an explicit
   *  `<profile>/` prefix must name one). */
  isListedProfile(name: string): boolean {
    return !!this.config.profiles[name];
  }

  /** Profiles as listed, each with its enabled flag. */
  listProfiles(): Array<{ name: string; enabled: boolean }> {
    return Object.entries(this.config.profiles).map(([name, e]) => ({ name, enabled: e.enabled }));
  }

  /** The conversation keys pinned to `name`. */
  conversationsFor(name: string): string[] {
    return [...this.conversations.entries()].filter(([, p]) => p.profile === name).map(([k]) => k);
  }

  /** Whether `name` is a known, enabled profile. An unlisted name is treated as
   *  enabled (so an existing `profiles/<name>/` dir works before it is added). */
  isEnabled(name: string): boolean {
    const entry = this.config.profiles[name];
    return entry ? entry.enabled : true;
  }

  /** Enabled profile names in listing order; the default first when it qualifies. */
  enabledProfiles(): string[] {
    const listed = Object.entries(this.config.profiles)
      .filter(([, e]) => e.enabled)
      .map(([name]) => name);
    if (listed.length === 0) return [this.defaultProfile];
    return listed.includes(this.defaultProfile)
      ? [this.defaultProfile, ...listed.filter((n) => n !== this.defaultProfile)]
      : listed;
  }

  private scopeFor(name: string): AccountScope {
    return profileAccount(name, { nativeMcpAgentId: this.config.profiles[name]?.nativeMcpAgentId });
  }

  /** The account scope to authenticate at startup: the configured default profile
   *  when it is enabled, else the first enabled profile — the same selection
   *  `resolve`/`enabledProfiles` use for a fresh conversation. The Nitro startup
   *  auth plugin boots inside this scope, so a profiles-only install authenticates
   *  a profile account and never needs root credentials. */
  bootScope(): AccountScope {
    this.reloadIfChanged();
    return this.scopeFor(this.enabledProfiles()[0]);
  }

  /** Whether any enabled profile declares its own native-MCP agent id. The pool
   *  reads this so the shared MCP bridge exists for a profile whose agent id is
   *  only in profiles.json (no global M365_NATIVE_MCP_AGENT_ID), letting the
   *  `/<key>/mcp` callbacks route to the parked call. */
  hasNativeAgent(): boolean {
    this.reloadIfChanged();
    return this.enabledProfiles().some((n) => !!this.config.profiles[n]?.nativeMcpAgentId);
  }

  /**
   * Resolve the profile for `(conversationKey, model)`:
   *   1. an explicit `<profile>/<model>` prefix wins and pins the conversation;
   *   2. a `pick` (move-on-exhaustion) chooses among the enabled profiles and
   *      re-pins, overriding any existing pin — that is what a move is;
   *   3. else the conversation's pinned profile;
   *   4. else assign the default (or the first enabled profile) and record it.
   */
  resolve(
    conversationKey: string | undefined,
    model: string,
    pick?: (candidates: string[]) => string | undefined,
  ): RoutedProfile {
    this.reloadIfChanged();

    const slash = model.indexOf("/");
    if (slash > 0) {
      // Only a prefix naming a profile listed in profiles.json is an override;
      // anything else (e.g. "openai/gpt-5") is a plain model id, left unchanged —
      // no pin, no profile dir created.
      const name = model.slice(0, slash);
      if (this.config.profiles[name]) {
        const bare = model.slice(slash + 1);
        if (conversationKey) this.pin(conversationKey, name);
        return { name, model: bare, scope: this.scopeFor(name) };
      }
    }

    const candidates = this.enabledProfiles();
    if (pick) {
      const moved = pick(candidates);
      if (moved) {
        if (conversationKey) this.pin(conversationKey, moved);
        return { name: moved, model, scope: this.scopeFor(moved) };
      }
    } else if (conversationKey) {
      // Ignore a pin to a profile that is no longer listed (a removed profile):
      // it falls through to a fresh assignment on an enabled profile.
      const pinned = this.conversations.get(conversationKey)?.profile;
      if (pinned && this.isListedProfile(pinned)) {
        this.pin(conversationKey, pinned);
        return { name: pinned, model, scope: this.scopeFor(pinned) };
      }
    }

    const name = (this.isEnabled(this.defaultProfile) ? this.defaultProfile : candidates[0]) ?? this.defaultProfile;
    if (conversationKey) this.pin(conversationKey, name);
    return { name, model, scope: this.scopeFor(name) };
  }

  /** Whether `name`'s priority-access budget for `model` is used up right now
   *  (the account daily limit, the model's metered budget, or a remembered
   *  model-id wall), checked inside that profile's own scope. */
  exhaustedFor(name: string, model: string): boolean {
    return runInAccount(this.scopeFor(name), () => {
      if (activePriorityAccessExhaustion(DAILY_TURN_LIMIT_KEY)) return true;
      return activePriorityAccessExhaustion(meteredBudgetOf(model) ?? model) !== null;
    });
  }

  /**
   * Like `resolve`, but moves off a profile whose budget for `model` is used up.
   * The intended profile (pin/default) is kept when it still has budget; when it
   * is walled and another enabled profile has budget, the conversation moves there
   * and is re-pinned. With no alternative it stays, so the handler 429s as today.
   * An explicit `<profile>/` prefix is never moved.
   */
  resolveWithBudget(
    conversationKey: string | undefined,
    model: string,
    isNativeCallParked?: () => boolean,
  ): RoutedProfile {
    if (model.indexOf("/") > 0) return this.resolve(conversationKey, model);
    const intended = this.resolve(conversationKey, model);
    if (!this.exhaustedFor(intended.name, intended.model)) return intended;
    // Never move a conversation whose native tool call is parked: its held M365
    // turn lives on the pinned profile, so a move would strand the parked call
    // until it times out. Stay put (the handler then 429s / serves a fallback).
    if (isNativeCallParked?.()) return intended;
    const withBudget = this.enabledProfiles().find((n) => !this.exhaustedFor(n, intended.model));
    if (!withBudget || withBudget === intended.name) return intended;
    if (conversationKey) this.pin(conversationKey, withBudget);
    return { name: withBudget, model: intended.model, scope: this.scopeFor(withBudget) };
  }

  /** Pin `conversationKey` to `name` and mark it active now. A new or changed pin
   *  is written at once; the same pin's `at` at most once a minute. */
  pin(conversationKey: string, name: string, now = Date.now()): void {
    const known = this.conversations.get(conversationKey);
    this.conversations.set(conversationKey, { profile: name, at: now });
    if (known?.profile !== name || now - this.convSavedAt >= PIN_TOUCH_WRITE_MS) this.saveConversations(now);
  }

  /** The profile currently pinned to `conversationKey`, if any. */
  pinnedProfile(conversationKey: string): string | undefined {
    return this.conversations.get(conversationKey)?.profile;
  }

  private reloadIfChanged(): void {
    let mtime = -1;
    try {
      mtime = statSync(this.path).mtimeMs;
    } catch {
      mtime = -1;
    }
    if (mtime !== this.mtimeMs) this.reloadProfiles();
    this.reloadConversationsIfChanged();
  }

  /** Reload conversations.json when it changed on disk (e.g. a CLI `rm` rewrote
   *  it), so externally dropped pins don't come back from this process's memory. */
  private reloadConversationsIfChanged(): void {
    let mtime = -1;
    try {
      mtime = statSync(this.convPath).mtimeMs;
    } catch {
      mtime = -1;
    }
    if (mtime !== this.convMtimeMs) this.loadConversations();
  }

  private reloadProfiles(): void {
    this.config = loadProfilesConfig(this.path);
    try {
      this.mtimeMs = statSync(this.path).mtimeMs;
    } catch {
      this.mtimeMs = -1;
    }
  }

  private loadConversations(): void {
    if (!existsSync(this.convPath)) {
      this.conversations = new Map();
      this.convMtimeMs = -1;
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.convPath, "utf-8")) as Record<string, unknown>;
      // An old-format pin has no `at`: it counts as active from this load.
      const now = Date.now();
      const map = new Map<string, Pin>();
      for (const [key, value] of Object.entries(raw)) {
        const pin = parsePin(value);
        if (pin) map.set(key, { profile: pin.profile, at: pin.at ?? now });
      }
      this.conversations = map;
    } catch {
      // A corrupt map is not fatal: start empty, it is rebuilt from assignments.
    }
    this.convMtimeMs = this.convMtime();
  }

  /** Write the map, first dropping pins idle past the conversation TTL. */
  private saveConversations(now = Date.now()): void {
    const cutoff = now - conversationTtlMs();
    const out: Record<string, { profile: string; at: string }> = {};
    for (const [key, pin] of this.conversations) {
      if (pin.at < cutoff) this.conversations.delete(key);
      else out[key] = { profile: pin.profile, at: new Date(pin.at).toISOString() };
    }
    writeJsonPrivate(this.convPath, out);
    this.convSavedAt = now;
    // Track our own write's mtime so reloadConversationsIfChanged() doesn't treat
    // it as an external change and reload it back in.
    this.convMtimeMs = this.convMtime();
  }

  private convMtime(): number {
    try {
      return statSync(this.convPath).mtimeMs;
    } catch {
      return -1;
    }
  }
}

/** The process registry when M365_PROFILES is on, else null. Cached per process. */
let cached: ProfileRegistry | null | undefined;
export function profileRegistryFromEnv(env: EnvLike = process.env): ProfileRegistry | null {
  if (cached === undefined) cached = profilesEnabled(env) ? new ProfileRegistry() : null;
  return cached;
}

/** For tests: drop the cached process registry. */
export function resetProfileRegistry(): void {
  cached = undefined;
}

/** Whether any enabled profile has its own native-MCP agent id. Null registry
 *  (profiles off) ⇒ false, so the pool then falls back to the env id alone. */
export function anyProfileHasNativeAgent(env: EnvLike = process.env): boolean {
  return !!profileRegistryFromEnv(env)?.hasNativeAgent();
}

/**
 * Run `fn` inside the account scope of the profile that serves `(conversationKey,
 * body.model)`, stripping any `<profile>/` prefix from `body.model` first. With no
 * registry (profiles off) it is a transparent pass-through — today's behaviour.
 */
export function withProfile<T>(
  registry: ProfileRegistry | null,
  conversationKey: string | undefined,
  body: { model: string },
  fn: () => T,
  isNativeCallParked?: () => boolean,
): T {
  if (!registry) return fn();
  const originalModel = body.model;
  const routed = registry.resolveWithBudget(conversationKey, body.model, isNativeCallParked);
  if (routed.model !== body.model) body.model = routed.model;
  const first = runInAccount(routed.scope, fn);
  // The replay (item 5) only applies to an awaited Response; a synchronous
  // (test) fn is returned unchanged.
  if (!(first instanceof Promise)) return first;
  return replayRefusedTurn(registry, conversationKey, body, fn, routed, originalModel, isNativeCallParked, first) as unknown as T;
}

/**
 * Replay a turn that the pinned profile refused for an exhausted priority-access
 * budget BEFORE anything streamed to the client (a whole 429, marked with
 * PRIORITY_ACCESS_EXHAUSTED_HEADER). The refusal has now recorded the wall, so a
 * re-resolve moves to another enabled profile with budget and runs the same
 * request there (fresh conversation, full-history replay, via the new account
 * scope's session key). Never for an explicit `<profile>/` prefix, and never
 * while a native tool call is parked. A streaming refusal (HTTP 200 already
 * committed) never carries the header, so it is left as today.
 */
async function replayRefusedTurn(
  registry: ProfileRegistry,
  conversationKey: string | undefined,
  body: { model: string },
  fn: () => unknown,
  routed: RoutedProfile,
  originalModel: string,
  isNativeCallParked: (() => boolean) | undefined,
  firstResult: Promise<unknown>,
): Promise<unknown> {
  const res = await firstResult;
  if (!(res instanceof Response) || !res.headers.get(PRIORITY_ACCESS_EXHAUSTED_HEADER)) return res;
  if (isNativeCallParked?.()) return res;
  const slash = originalModel.indexOf("/");
  if (slash > 0 && registry.isListedProfile(originalModel.slice(0, slash))) return res;
  const next = registry.resolveWithBudget(conversationKey, routed.model, isNativeCallParked);
  if (next.name === routed.name) return res;
  return runInAccount(next.scope, fn);
}
