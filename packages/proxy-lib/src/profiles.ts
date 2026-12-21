import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DefaultRoute, PolicyRule } from "@m365-copilot/core";

/**
 * Account profiles: one M365 identity (credentials + MSAL cache + optional
 * Copilot Studio agent) per proxy process, addressed by a model-ID prefix.
 *
 * `config/profiles.json` is the registry (gitignored; `profiles.example.json`
 * is the committed template). Each entry names the port its proxy listens on,
 * the data dir that holds its credentials/cache/logs, and extra env for the
 * process. Clients address a profile with `<profile>/<model>` (or the older
 * `m365/<profile>/<model>`); the proxy forwards cross-profile requests to the
 * owning port, so one base URL serves every account.
 */
export interface ProfileConfig {
  /** TCP port this profile's proxy listens on. */
  port: number;
  /** Credentials/cache/browser-profile/log dir. `~` is expanded; a relative
   *  path resolves against the repo root (the proxy's cwd). */
  dataDir?: string;
  /** Extra environment for the profile's proxy process, e.g. M365_AGENT_ID,
   *  M365_FRAMING_VARIANT. Values win over `.env` because they are set on the
   *  child process before Node loads the env file. */
  env?: Record<string, string>;
  /** Deprecated configuration metadata; never restricts execution or discovery. */
  models?: string[];
  notes?: string;
  /** Opt-in observability for this profile's worker (OBSERVABILITY-PLAN.md).
   *  Mapped to M365_* env in buildManagedWorkerEnv; enabling it restarts only
   *  this profile, never the one you're actively using. */
  observe?: ObserveConfig;
  /** Per-profile model policy (§71): cost-tier filtering, route-level allow/deny,
   *  and per-model default routes. Mapped to M365_* env in buildManagedWorkerEnv. */
  modelPolicy?: ModelPolicyConfig;
  /** Opt out of the registry's top-level `defaults` merge. Set false for an
   *  account that must not inherit the shared agent/policy (e.g. a different
   *  tenant). Defaults to inheriting. */
  inheritDefaults?: boolean;
}

/** Registry-wide defaults merged under every inheriting profile (profile keys
 *  win). Lets the shared agent ID, StreamHub variants and model policy live in
 *  one place instead of being repeated on each account. Applied at load by
 *  loadProfileRegistry; writers use loadRawProfileRegistry to keep the compact
 *  on-disk form. */
export interface ProfileDefaults {
  /** Shared env merged under each profile's env (profile keys win). */
  env?: Record<string, string>;
  /** Shared observability, merged under each profile's observe (profile wins). */
  observe?: ObserveConfig;
  /** Shared model policy used when a profile declares none of its own. */
  modelPolicy?: ModelPolicyConfig;
}

/** Per-profile model policy (ProfileConfig.modelPolicy), serialized verbatim to
 *  the worker's M365_MODEL_POLICY JSON. Allow/deny rules match the decomposed
 *  route axes { model (glob), transport, scenario, agent, tier }, so a rule can
 *  target a transport/scenario combo — e.g. deny opus-5.5 on chathub — without
 *  encoding the suffix grammar. Shape mirrors core ModelPolicy (all optional). */
export interface ModelPolicyConfig {
  /** Allow credit-billed routes (Astra, Fable, cowork/code). Default FALSE (credit-safe). */
  allowCredits?: boolean;
  /** Allow metered daily-budget routes (Opus 5.5, Sonnet 5.5, Sol paid). Default TRUE. */
  allowMetered?: boolean;
  /** Ordered allow/deny rules. Deny wins; if any allow rule exists a route must match one. */
  rules?: PolicyRule[];
  /** Per-model default route for a bare id, e.g. {"claude-auto":{"transport":"streamhub","scenario":"paid"}}. */
  routes?: Record<string, DefaultRoute>;
}

/** Per-profile observability knobs (ProfileConfig.observe). */
export interface ObserveConfig {
  /** Emit the per-turn `[access]` log line (M365_ACCESS_LOG). Unset defaults to
   *  on under M365_DEBUG. */
  accessLog?: boolean;
  /** Pin this worker's transport for diagnosis without the global M365_TRANSPORT.
   *  "auto" keeps the per-model default (getTransportForModel). */
  probeTransport?: "auto" | "chathub" | "streamhub";
}

export type ProfileRoutingMode = "fixed" | "auto";

/** Resolve the managed gateway routing mode in runtime-env > registry > default order. */
export function resolveProfileRoutingMode(
  envMode: string | undefined,
  registryMode: ProfileRoutingMode | undefined,
): ProfileRoutingMode {
  if (envMode !== undefined) {
    if (envMode !== "fixed" && envMode !== "auto") {
      throw new Error('M365_ROUTING_MODE must be "fixed" or "auto"');
    }
    return envMode;
  }
  return registryMode ?? "auto";
}

export interface ProfileRoutingConfig {
  /** Account selection for new requests at the managed gateway. */
  mode: ProfileRoutingMode;
  /** TCP port the managed gateway listens on; must not match a worker port. */
  port: number;
}

export interface ProfileRegistry {
  $schema?: string;
  /** Profile name that the CLI's "default" shorthand (`pnpm profiles
   *  start/stop/env default`, `pnpm proxy`) resolves to when no profile is
   *  literally named "default". Lets a renamed profile (e.g. "default" ->
   *  "ato") keep being the one scripts/docs target, by updating this one
   *  value instead of hardcoding the name anywhere in code. */
  defaultProfile?: string;
  /** Optional managed multi-profile gateway configuration. Omitted preserves
   *  legacy direct-profile startup and routing behavior. */
  routing?: ProfileRoutingConfig;
  /** Shared defaults merged under every inheriting profile at load. Removed from
   *  the resolved registry loadProfileRegistry returns; preserved verbatim by
   *  loadRawProfileRegistry for the write paths. */
  defaults?: ProfileDefaults;
  profiles: Record<string, ProfileConfig>;
}

/**
 * Resolve the CLI's "default" shorthand to an actual profile name. A profile
 * literally named "default" always wins (back-compat); only when none exists
 * does `registry.defaultProfile` apply. Non-"default" names pass through
 * unchanged. Throws when "default" is requested but unresolvable, so callers
 * can surface the message via their own CLI error convention.
 */
export function resolveDefaultKeyword(name: string, registry: ProfileRegistry): string {
  if (name !== "default" || registry.profiles["default"]) return name;
  const target = registry.defaultProfile;
  if (!target) {
    throw new Error(
      'no profile named "default" and no "defaultProfile" set in the registry — ' +
        'use an explicit profile name, or add "defaultProfile": "<name>"',
    );
  }
  if (!registry.profiles[target]) {
    throw new Error(`"defaultProfile": "${target}" does not match any registered profile`);
  }
  return target;
}

export const DEFAULT_PROFILES_FILE = "config/profiles.json";

/** The profile this process serves. Set by the profile launcher. */
export function localProfileName(): string {
  return process.env.M365_PROFILE?.trim() ?? "";
}

/** Absolute path of the registry file (`M365_PROFILES_FILE` overrides). */
export function profilesFilePath(file?: string): string {
  const chosen = file || process.env.M365_PROFILES_FILE || DEFAULT_PROFILES_FILE;
  return isAbsolute(chosen) ? chosen : resolve(process.cwd(), chosen);
}

/** Load the registry. A missing file is an empty registry so the proxy still
 *  serves bare model IDs when profiles were never configured. */
const PROFILE_NAME = /^[A-Za-z0-9._-]+$/;

function isPathWithin(parent: string, child: string): boolean {
  const fromParent = relative(parent, child);
  return fromParent === "" || (fromParent !== ".." && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent));
}

/** Resolve symlinks in existing path components while preserving missing suffixes. */
function canonicalDataDir(path: string): string {
  let candidate = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(candidate);
      return resolve(real, ...suffix.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(candidate);
      if (parent === candidate) throw err;
      suffix.push(basename(candidate));
      candidate = parent;
    }
  }
}

/**
 * Reject account data directories that alias or contain one another. Callers
 * pass the launcher's fully resolved paths so defaults and path expansion use
 * exactly the same convention as worker startup; existing symlinks are
 * canonicalized here before comparing path components.
 */
export function validateNonOverlappingDataDirs(resolvedDataDirs: Record<string, string>): void {
  const canonical = Object.entries(resolvedDataDirs).map(([name, path]) => {
    if (!isAbsolute(path)) throw new Error(`profile "${name}" dataDir must be an absolute resolved path`);
    return [name, canonicalDataDir(path)] as const;
  });

  for (let i = 0; i < canonical.length; i++) {
    const [name, path] = canonical[i];
    for (let j = i + 1; j < canonical.length; j++) {
      const [otherName, otherPath] = canonical[j];
      if (isPathWithin(path, otherPath) || isPathWithin(otherPath, path)) {
        throw new Error(`profile data dirs overlap: "${name}" (${path}) and "${otherName}" (${otherPath})`);
      }
    }
  }
}

function validateProfileRegistry(raw: unknown, path: string): ProfileRegistry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${path}: expected an object with a "profiles" map`);
  }
  const registry = raw as Partial<ProfileRegistry>;
  if (!registry.profiles || typeof registry.profiles !== "object" || Array.isArray(registry.profiles)) {
    throw new Error(`${path}: expected an object with a "profiles" map`);
  }

  let routing: ProfileRoutingConfig | undefined;
  if (registry.routing !== undefined) {
    if (!registry.routing || typeof registry.routing !== "object" || Array.isArray(registry.routing)) {
      throw new Error(`${path}: "routing" must be an object`);
    }
    const value = registry.routing as Partial<ProfileRoutingConfig>;
    const unknownKeys = Object.keys(value).filter((key) => key !== "mode" && key !== "port");
    if (unknownKeys.length) {
      throw new Error(`${path}: unknown routing property "${unknownKeys[0]}"`);
    }
    const mode = value.mode === undefined ? "auto" : value.mode;
    if (mode !== "fixed" && mode !== "auto") {
      throw new Error(`${path}: routing mode must be "fixed" or "auto"`);
    }
    if (!Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65535) {
      throw new Error(`${path}: routing has invalid port ${String(value.port)}`);
    }
    routing = { mode, port: value.port as number };
  }

  if (registry.defaults !== undefined) {
    const d = registry.defaults as Partial<ProfileDefaults>;
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      throw new Error(`${path}: "defaults" must be an object`);
    }
    const unknown = Object.keys(d).filter((k) => k !== "env" && k !== "observe" && k !== "modelPolicy");
    if (unknown.length) {
      throw new Error(`${path}: unknown defaults property "${unknown[0]}"`);
    }
    if (d.env !== undefined && (
      !d.env || typeof d.env !== "object" || Array.isArray(d.env) ||
      Object.values(d.env).some((v) => typeof v !== "string")
    )) {
      throw new Error(`${path}: "defaults" env values must be strings`);
    }
  }

  const ports = new Map<number, string>();
  for (const [name, value] of Object.entries(registry.profiles)) {
    if (!PROFILE_NAME.test(name)) {
      throw new Error(`${path}: invalid profile name "${name}" (use letters, digits, dot, dash, underscore)`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${path}: profile "${name}" must be an object`);
    }
    const profile = value as ProfileConfig;
    if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
      throw new Error(`${path}: profile "${name}" has invalid port ${String(profile.port)}`);
    }
    const owner = ports.get(profile.port);
    if (owner) {
      throw new Error(`${path}: profiles "${owner}" and "${name}" both use port ${profile.port}`);
    }
    ports.set(profile.port, name);
    if (profile.models !== undefined && (
      !Array.isArray(profile.models) ||
      profile.models.some((model) => typeof model !== "string")
    )) {
      throw new Error(`${path}: profile "${name}" models must be an array of strings`);
    }

    if (profile.dataDir !== undefined && typeof profile.dataDir !== "string") {
      throw new Error(`${path}: profile "${name}" dataDir must be a string`);
    }
    if (profile.env !== undefined && (
      !profile.env ||
      typeof profile.env !== "object" ||
      Array.isArray(profile.env) ||
      Object.values(profile.env).some((v) => typeof v !== "string")
    )) {
      throw new Error(`${path}: profile "${name}" env values must be strings`);
    }
    if (profile.inheritDefaults !== undefined && typeof profile.inheritDefaults !== "boolean") {
      throw new Error(`${path}: profile "${name}" inheritDefaults must be a boolean`);
    }
  }


  if (routing) {
    const owner = ports.get(routing.port);
    if (owner) {
      throw new Error(`${path}: routing gateway and profile "${owner}" both use port ${routing.port}`);
    }
    const resolvedDataDirs = Object.fromEntries(
      Object.entries(registry.profiles).map(([name, profile]) => [
        name,
        resolveDataDir(profile.dataDir ?? `~/.config/opencode-m365/profiles/${name}`),
      ]),
    );
    try {
      validateNonOverlappingDataDirs(resolvedDataDirs);
    } catch (err) {
      throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (registry.defaultProfile !== undefined) {
    if (typeof registry.defaultProfile !== "string" || !registry.profiles[registry.defaultProfile]) {
      throw new Error(`${path}: "defaultProfile": "${String(registry.defaultProfile)}" does not match any registered profile`);
    }
  }

  return { ...registry, ...(routing ? { routing } : {}) } as ProfileRegistry;
}

/** Load the registry verbatim, preserving the top-level `defaults` block and the
 *  compact (un-merged) profiles. Use for the write paths so round-tripping the
 *  file keeps shared config in one place. */
export function loadRawProfileRegistry(file?: string): ProfileRegistry {
  const path = profilesFilePath(file);
  if (!existsSync(path)) return { profiles: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${path}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateProfileRegistry(raw, path);
}

/** Merge the registry's `defaults` under a single profile. Profile keys win:
 *  `env` and `observe` are shallow-merged, `modelPolicy` is inherited only when
 *  the profile declares none. `inheritDefaults: false` returns the profile
 *  unchanged. */
export function resolveProfile(profile: ProfileConfig, defaults?: ProfileDefaults): ProfileConfig {
  if (!defaults || profile.inheritDefaults === false) return profile;
  const merged: ProfileConfig = { ...profile };
  if (defaults.env || profile.env) merged.env = { ...defaults.env, ...profile.env };
  if (defaults.observe || profile.observe) merged.observe = { ...defaults.observe, ...profile.observe };
  if (!profile.modelPolicy && defaults.modelPolicy) merged.modelPolicy = structuredClone(defaults.modelPolicy);
  return merged;
}

/** Apply `defaults` to every profile and drop the now-redundant `defaults` key.
 *  A registry without defaults is returned unchanged. */
export function applyProfileDefaults(registry: ProfileRegistry): ProfileRegistry {
  if (!registry.defaults) return registry;
  const { defaults, ...rest } = registry;
  const profiles: Record<string, ProfileConfig> = {};
  for (const [name, profile] of Object.entries(registry.profiles)) {
    profiles[name] = resolveProfile(profile, defaults);
  }
  return { ...rest, profiles };
}

/** Runtime registry: `defaults` merged into every inheriting profile and then
 *  removed. Every consumer that reads a profile's env/observe/modelPolicy sees
 *  the effective values. */
export function loadProfileRegistry(file?: string): ProfileRegistry {
  return applyProfileDefaults(loadRawProfileRegistry(file));
}

/** Profile names, local profile included even if it isn't in the file. */
export function profileNames(registry: ProfileRegistry = loadProfileRegistry()): string[] {
  const names = Object.keys(registry.profiles);
  const local = localProfileName();
  if (local && !names.includes(local)) names.push(local);
  return names;
}

/** Expand `~` and resolve a relative data dir against the repo root. */
export function resolveDataDir(dataDir: string): string {
  if (dataDir === "~") return homedir();
  if (dataDir.startsWith("~/")) return join(homedir(), dataDir.slice(2));
  return isAbsolute(dataDir) ? dataDir : resolve(process.cwd(), dataDir);
}

/**
 * Split a profile-prefixed model ID.
 *
 * - `m365/<profile>/<model>` is always split (the explicit legacy form).
 * - `<profile>/<model>` is split only when `<profile>` is a known profile, so a
 *   future model ID that happens to contain a slash is left alone.
 */
export function splitProfileModel(
  model: string,
  names: Iterable<string> = [],
): { profile?: string; model: string } {
  const explicit = /^m365\/([^/]+)\/(.+)$/.exec(model);
  if (explicit) return { profile: explicit[1], model: explicit[2] };

  const bare = /^([^/]+)\/(.+)$/.exec(model);
  if (bare && new Set(names).has(bare[1])) return { profile: bare[1], model: bare[2] };

  return { model };
}

/** Port for a profile, or undefined when it isn't registered. */
export function profilePort(name: string, registry: ProfileRegistry = loadProfileRegistry()): number | undefined {
  const port = registry.profiles[name]?.port;
  return typeof port === "number" && Number.isFinite(port) ? port : undefined;
}

export interface ModelEntry {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  [key: string]: unknown;
}

export interface ModelsPayload {
  object: "list";
  data: ModelEntry[];
}

/**
 * Add `<profile>/<model>` entries for every profile to an OpenAI `/v1/models`
 * payload, keeping the bare IDs for the local profile's backward compatibility.
 * Namespaced entries are what the gateway forwards on, so clients can hold one
 * base URL and address every account.
 */
export function withProfileModels(payload: ModelsPayload, profiles: string[]): ModelsPayload {
  const seen = new Set(payload.data.map((m) => m.id));
  const data = [...payload.data];
  for (const profile of profiles) {
    for (const model of payload.data) {
      const id = `${profile}/${model.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      data.push({ ...model, id, owned_by: `microsoft/${profile}` });
    }
  }
  return { ...payload, data };
}
