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
//
// Native tool requests (tools on the Chat backend, a profile with the native
// agent) are routed by tool profile first (tool-bindings.ts): M365 caches an
// agent's tool list for minutes, so each profile serves one harness's tools at a
// time. tool-bindings.json sits beside conversations.json.

import { existsSync, readFileSync, writeFileSync, renameSync, statSync, mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import {
  DAILY_TURN_LIMIT_KEY,
  activePriorityAccessExhaustion,
  configDir,
  createLogger,
  envFlag,
  gatingBudgetOf,
  officeAgentFor,
  officeAgentRefuses,
  officeAgentUsedUp,
  profileAccount,
  resolveModelRoute,
  runInAccount,
  toolProfileOf,
  warnOnStderr,
  type AccountScope,
  type EnvLike,
  type Message,
  type ToolProfileInput,
} from "@m365-copilot/core";
import { auxConfig } from "./aux-pool.js";
import { matchAuxRequest } from "./aux-rules.js";
import { conversationTtlMs } from "./conversation-ttl.js";
import { nativeMcpAgentId } from "./native-mcp.js";
import { DEFAULT_CHAT_MODEL } from "./schemas.js";
import { ToolBindings, noneFreeMode, runWithToolRoute, toolBindingsFile, type ToolRoute } from "./tool-bindings.js";

const log = createLogger("profiles");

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
  /** Which tool profile each profile serves (native tool requests). */
  readonly toolBindings: ToolBindings;

  constructor(opts: { profilesFile?: string; toolBindings?: ToolBindings } = {}) {
    this.path = opts.profilesFile ?? profilesFile();
    this.convPath = conversationsFile(this.path);
    this.toolBindings = opts.toolBindings ?? new ToolBindings({
      file: toolBindingsFile(this.path),
      onEvict: (profile, b, idleMs) => log.info(`tool-profile ${b.toolProfile} → ${profile} (evicted, idle ${Math.round(idleMs / 1000)} s)`),
    });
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
      // An Office app's model counts on the app's own allowance (core office-agent.ts).
      const route = resolveModelRoute(model);
      const app = route.error ? null : officeAgentFor(route.backend);
      if (app) return officeAgentUsedUp(app, route.model) !== null || officeAgentRefuses(app, route.model);
      return activePriorityAccessExhaustion(gatingBudgetOf(model) ?? model) !== null;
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

  /** Whether `name` serves native tool requests: its own agent id, else the env one. */
  hasNativeAgentFor(name: string): boolean {
    return !!(this.config.profiles[name]?.nativeMcpAgentId ?? nativeMcpAgentId());
  }

  /**
   * Route a native tool request by its tool profile (tool-bindings.ts): the
   * pinned profile while it is bound to this tool profile, else another profile
   * bound to it, else a free one, which is bound to it. The candidates are the
   * enabled profiles with the native agent and budget for `model`. With none
   * free it routes as `resolveWithBudget` and the route carries a notice. An
   * explicit `<profile>/` prefix, or a parked native call, keeps today's routing.
   */
  resolveNative(
    conversationKey: string | undefined,
    model: string,
    toolProfile: string,
    userAgent?: string | null,
    isNativeCallParked?: () => boolean,
  ): RoutedProfile & { toolRoute: ToolRoute } {
    const slash = model.indexOf("/");
    const prefixed = slash > 0 && this.isListedProfile(model.slice(0, slash));
    if (prefixed || isNativeCallParked?.()) {
      const routed = this.resolveWithBudget(conversationKey, model, isNativeCallParked);
      this.toolBindings.touch(routed.name, toolProfile);
      return { ...routed, toolRoute: { profile: routed.name, toolProfile } };
    }
    const own = this.tryResolveNative(conversationKey, model, toolProfile, userAgent);
    if (own) return own;
    const routed = this.resolveWithBudget(conversationKey, model);
    const notice = `No profile is free for this tool list (${toolProfile}): every profile with the native agent serves another harness's tools, so this turn runs on ${routed.name} and may see them.`;
    log.info(`tool-profile ${toolProfile} → ${routed.name} (none-free)`);
    warnOnStderr(notice);
    return { ...routed, toolRoute: { profile: routed.name, toolProfile, notice } };
  }

  /**
   * `resolveNative`'s own-profile routes only: the pinned or another profile bound
   * to this tool profile, else a free one, which is bound to it. Null when every
   * candidate serves another tool profile (none free); then nothing is pinned or bound.
   */
  tryResolveNative(
    conversationKey: string | undefined,
    model: string,
    toolProfile: string,
    userAgent?: string | null,
  ): (RoutedProfile & { toolRoute: ToolRoute }) | null {
    this.reloadIfChanged();
    const pinned = conversationKey ? this.conversations.get(conversationKey)?.profile : undefined;
    const choice = this.toolBindings.choose({
      toolProfile,
      pinned,
      candidates: this.nativeCandidates(model),
      load: (n) => this.conversationsFor(n).length,
      userAgent: userAgent ?? undefined,
    });
    if (!choice) return null;
    log.info(`tool-profile ${toolProfile} → ${choice.profile} (${choice.reason})`);
    if (conversationKey) this.pin(conversationKey, choice.profile);
    return { name: choice.profile, model, scope: this.scopeFor(choice.profile), toolRoute: { profile: choice.profile, toolProfile } };
  }

  /** The enabled profiles with the native agent and budget for `model`. */
  nativeCandidates(model: string): string[] {
    return this.enabledProfiles().filter((n) => this.hasNativeAgentFor(n) && !this.exhaustedFor(n, model));
  }

  /** `/mcp` traffic for a routed native conversation: a `tools/list`, or a
   *  `tools/call` starting or ending, keeps its profile's binding alive. */
  noteToolTraffic(route: ToolRoute, kind: "list" | "call-start" | "call-end"): void {
    if (kind === "call-start") this.toolBindings.callStarted(route.profile, route.toolProfile);
    else if (kind === "call-end") this.toolBindings.callEnded(route.profile, route.toolProfile);
    else this.toolBindings.touch(route.profile, route.toolProfile);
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

/** The request fields `withProfile` reads: the model, and the tools that make a
 *  request a native tool request. The Responses and Messages schemas leave the
 *  model optional; such a request is routed as the default chat model, which the
 *  handler fills in downstream. */
export interface RoutableBody {
  model?: string;
  tools?: unknown;
  tool_choice?: unknown;
  messages?: unknown;
}

export interface WithProfileOptions {
  /** Whether the request answers a parked native tool call (never moved then). */
  isNativeCallParked?: () => boolean;
  /** The client's user-agent, kept on a tool-profile binding for the dashboard. */
  userAgent?: string | null;
}

/**
 * The tool profile of a native tool request, else null: tools the model may
 * call, on the Chat backend, a profile with the native agent, and not an aux
 * request (aux-rules.ts; those are served toolless on the aux pool).
 */
export function nativeToolProfile(registry: ProfileRegistry, body: RoutableBody): string | null {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
  const choice = body.tool_choice;
  if (choice === "none" || (choice && typeof choice === "object" && "type" in choice && choice.type === "none")) return null;
  const requested = body.model ?? DEFAULT_CHAT_MODEL;
  const slash = requested.indexOf("/");
  const model = slash > 0 && registry.isListedProfile(requested.slice(0, slash)) ? requested.slice(slash + 1) : requested;
  if (resolveModelRoute(model).backend !== "chat") return null;
  if (!registry.enabledProfiles().some((n) => registry.hasNativeAgentFor(n))) return null;
  if (Array.isArray(body.messages) && auxConfig().enabled && matchAuxRequest({ messages: body.messages as Message[], tools: body.tools })) return null;
  return toolProfileOf(body.tools as ToolProfileInput[]);
}

/**
 * Run `fn` inside the account scope of the profile that serves `(conversationKey,
 * body.model)`, stripping any `<profile>/` prefix from `body.model` first. A
 * native tool request is routed by its tool profile (`resolveNative`) and runs
 * with its tool route set (`currentToolRoute`). With no registry (profiles off)
 * it is a transparent pass-through — today's behaviour.
 */
export function withProfile<T>(
  registry: ProfileRegistry | null,
  conversationKey: string | undefined,
  body: RoutableBody,
  fn: () => T,
  opts: WithProfileOptions = {},
): T {
  if (!registry) return fn();
  const { isNativeCallParked } = opts;
  const originalModel = body.model ?? DEFAULT_CHAT_MODEL;
  const toolProfile = nativeToolProfile(registry, body);
  const route = (model: string): RoutedProfile & { toolRoute?: ToolRoute } => toolProfile
    ? registry.resolveNative(conversationKey, model, toolProfile, opts.userAgent, isNativeCallParked)
    : registry.resolveWithBudget(conversationKey, model, isNativeCallParked);
  if (toolProfile && noneFreeMode() === "wait") {
    const slash = originalModel.indexOf("/");
    const prefixed = slash > 0 && registry.isListedProfile(originalModel.slice(0, slash));
    if (!prefixed && !isNativeCallParked?.()) return waitForOwnProfile(registry, conversationKey, originalModel, toolProfile, fn, opts) as unknown as T;
  }
  const routed = route(originalModel);
  if (routed.model !== originalModel) body.model = routed.model;
  const first = runRouted(routed, fn);
  // The replay (item 5) only applies to an awaited Response; a synchronous
  // (test) fn is returned unchanged.
  if (!(first instanceof Promise)) return first;
  return replayRefusedTurn(registry, route, fn, routed, originalModel, isNativeCallParked, first) as unknown as T;
}

/** M365_TOOL_PROFILE_WAIT_MS: how long a native tool request waits for a free
 *  profile in "wait" mode before the 429 (default 60 s). */
export function noneFreeWaitMs(env: EnvLike = process.env): number {
  const n = Number(env.M365_TOOL_PROFILE_WAIT_MS?.trim() || NaN);
  return Number.isFinite(n) && n >= 0 ? n : 60_000;
}

/** The 429 a native tool request gets in "wait" mode when no profile freed in time. */
export const TOOL_PROFILE_BUSY_TYPE = "tool_profile_busy";

/**
 * "wait" mode: route a native tool request only to a profile that serves its own
 * tool list (`tryResolveNative`). With none free, poll until one frees (a binding
 * idles out) or `M365_TOOL_PROFILE_WAIT_MS` passes, then answer 429 with
 * Retry-After. Never runs the turn on a profile bound to another tool list, where
 * M365's cached tool list would be the other harness's (2026-12-24 tool loss).
 */
async function waitForOwnProfile<T>(
  registry: ProfileRegistry,
  conversationKey: string | undefined,
  model: string,
  toolProfile: string,
  fn: () => T,
  opts: WithProfileOptions,
): Promise<unknown> {
  const pollMs = Math.max(10, Number(process.env.M365_TOOL_PROFILE_POLL_MS) || 1_000);
  const deadline = Date.now() + noneFreeWaitMs();
  let warned = false;
  for (;;) {
    const own = registry.tryResolveNative(conversationKey, model, toolProfile, opts.userAgent);
    if (own) {
      if (warned) log.info(`tool-profile ${toolProfile} → ${own.name}: freed after waiting`);
      return runRouted(own, fn);
    }
    const candidates = registry.nativeCandidates(model);
    const freeAt = registry.toolBindings.nextFreeAt(candidates);
    if (!warned) {
      warned = true;
      const notice = `No profile is free for this tool list (${toolProfile}): every profile with the native agent serves another harness's tools. Waiting up to ${Math.round(noneFreeWaitMs() / 1000)} s for one to free instead of sharing it.`;
      log.info(`tool-profile ${toolProfile} → (none-free, waiting)`);
      warnOnStderr(notice);
    }
    const now = Date.now();
    if (now >= deadline) {
      const retryAfterS = Math.max(1, Math.ceil(((freeAt ?? now + 60_000) - now) / 1000));
      const message = `No M365 profile is free for this tool list: every profile with the native agent is serving another harness's tools, and running this turn there would mix the two tool lists. Retry in about ${retryAfterS} s.`;
      log.info(`tool-profile ${toolProfile} → 429 (none-free after ${Math.round(noneFreeWaitMs() / 1000)} s, retry ${retryAfterS} s)`);
      return new Response(JSON.stringify({ error: { message, type: TOOL_PROFILE_BUSY_TYPE, code: "tool_profile_busy" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": String(retryAfterS) },
      });
    }
    const untilFree = freeAt !== undefined ? Math.max(0, freeAt - now) : pollMs;
    await sleep(Math.min(pollMs, untilFree + 5, deadline - now));
  }
}

/** Run `fn` in the routed profile's account, with its tool route when it has one. */
function runRouted<T>(routed: RoutedProfile & { toolRoute?: ToolRoute }, fn: () => T): T {
  const { toolRoute } = routed;
  return toolRoute ? runWithToolRoute(toolRoute, () => runInAccount(routed.scope, fn)) : runInAccount(routed.scope, fn);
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
  route: (model: string) => RoutedProfile & { toolRoute?: ToolRoute },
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
  const next = route(routed.model);
  if (next.name === routed.name) return res;
  return runRouted(next, fn);
}
