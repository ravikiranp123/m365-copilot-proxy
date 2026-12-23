// Per-account (per-profile) file paths, carried through a request on an
// AsyncLocalStorage so the auth/agent/priority-access globals resolve to the
// profile serving this turn instead of one process-wide account.
//
// Off by default: with no scope entered, `currentAccount()` returns
// `defaultAccount()` — the single-account layout under
// `~/.config/opencode-m365/`, honouring today's `M365_CACHE_FILE` /
// `M365_SECRETS_FILE` / `M365_BROWSER_PROFILE` overrides byte-for-byte. The
// profile layout (`M365_PROFILES=1`) nests each account under
// `~/.config/opencode-m365/profiles/<name>/`, the layout the integration branch
// already uses, so existing `profiles/<name>` dirs work unchanged.

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The on-disk files that make up one M365 account. */
export interface AccountScope {
  /** Profile name; `"default"` for the single-account (non-profile) path. */
  readonly name: string;
  /** The account's own directory. */
  readonly dir: string;
  /** MSAL token cache (`msal-cache.json`). */
  readonly cacheFile: string;
  /** Stored credentials (`secrets.json`). */
  readonly secretsFile: string;
  /** Persistent login browser profile (`browser-profile/`). */
  readonly browserProfileDir: string;
  /** Tool-calling agent cache (`agent-id.json`). */
  readonly agentCacheFile: string;
  /** This account's own native-MCP agent id, when it has one. */
  readonly nativeMcpAgentId?: string;
}

/** The config dir, resolved live: `M365_CONFIG_DIR` when set (tests, non-standard
 *  installs), else `~/.config/opencode-m365`. Kept named `opencode-m365` (AGENTS.md). */
export function configDir(): string {
  return process.env.M365_CONFIG_DIR || join(homedir(), ".config", "opencode-m365");
}
/** The config dir at module load; back-compat for callers that read it as a const
 *  (auth.ts wam-account / login-debug). Profile paths use the live `configDir()`. */
export const CONFIG_DIR = configDir();
/** Where named profiles live: `<configDir>/profiles/<name>/`. */
export function profilesDir(): string {
  return join(configDir(), "profiles");
}
/** The profiles dir at module load; back-compat const. */
export const PROFILES_DIR = join(CONFIG_DIR, "profiles");

const madeDirs = new Set<string>();
function ensureDir(dir: string): void {
  if (madeDirs.has(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  madeDirs.add(dir);
}

/** A file under `dir`, unless an env override names an absolute path elsewhere
 *  (today's `resolveFile`: the override wins and no dir is created for it). */
function envPath(envVar: string, dir: string, name: string): string {
  const override = process.env[envVar];
  if (override) return override;
  ensureDir(dir);
  return join(dir, name);
}

let cachedDefault: AccountScope | undefined;
let cachedDefaultSig: string | undefined;

/** Today's single-account paths; identical to the pre-profile behaviour. */
export function defaultAccount(): AccountScope {
  const dir = configDir();
  const sig = [
    dir,
    process.env.M365_CACHE_FILE,
    process.env.M365_SECRETS_FILE,
    process.env.M365_BROWSER_PROFILE,
    process.env.M365_NATIVE_MCP_AGENT_ID,
  ].join("\u0000");
  if (!cachedDefault || cachedDefaultSig !== sig) {
    cachedDefault = {
      name: "default",
      dir,
      cacheFile: envPath("M365_CACHE_FILE", dir, "msal-cache.json"),
      secretsFile: envPath("M365_SECRETS_FILE", dir, "secrets.json"),
      browserProfileDir: envPath("M365_BROWSER_PROFILE", dir, "browser-profile"),
      agentCacheFile: join(dir, "agent-id.json"),
      nativeMcpAgentId: process.env.M365_NATIVE_MCP_AGENT_ID?.trim() || undefined,
    };
    cachedDefaultSig = sig;
  }
  return cachedDefault;
}

const profileCache = new Map<string, AccountScope>();

/** The allowed profile-name shape: a leading alphanumeric then up to 63 more of
 *  alphanumeric, `_` or `-`. Rejects path traversal (`.`, `..`, slashes) so a
 *  name can never escape the profiles dir. */
export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Throw unless `name` is a valid profile name (the one validator the CLI and
 *  `profileAccount()` share, so a traversal name can never reach the filesystem). */
export function validateProfileName(name: string): void {
  if (typeof name !== "string" || !PROFILE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid profile name ${JSON.stringify(name)}: use 1-64 characters of letters, digits, "_" or "-", starting with a letter or digit.`,
    );
  }
}

/** The files for a named profile under `profiles/<name>/`. */
export function profileAccount(
  name: string,
  opts: { nativeMcpAgentId?: string } = {},
): AccountScope {
  validateProfileName(name);
  const nativeMcpAgentId = opts.nativeMcpAgentId?.trim() || undefined;
  const dir = join(profilesDir(), name);
  const key = `${dir}\u0000${nativeMcpAgentId ?? ""}`;
  let scope = profileCache.get(key);
  if (!scope) {
    ensureDir(dir);
    scope = {
      name,
      dir,
      cacheFile: join(dir, "msal-cache.json"),
      secretsFile: join(dir, "secrets.json"),
      browserProfileDir: join(dir, "browser-profile"),
      agentCacheFile: join(dir, "agent-id.json"),
      nativeMcpAgentId,
    };
    profileCache.set(key, scope);
  }
  return scope;
}

const storage = new AsyncLocalStorage<AccountScope>();

/** The account serving the current turn; the default account outside any scope. */
export function currentAccount(): AccountScope {
  return storage.getStore() ?? defaultAccount();
}

/** Run `fn` with `scope` as the current account for the whole async call. */
export function runInAccount<T>(scope: AccountScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/**
 * Scope a pool session key by the current profile so two profiles never share a
 * pooled conversation, and a profile move yields a fresh one (full-history
 * replay). A no-op on the default account (profiles off, or the default profile)
 * and for an absent key, so today's single-account keying is byte-for-byte
 * unchanged.
 */
export function scopeSessionKey(key: string | undefined): string | undefined {
  const { name } = currentAccount();
  if (key === undefined || name === "default") return key;
  return `${name}\u0000${key}`;
}
