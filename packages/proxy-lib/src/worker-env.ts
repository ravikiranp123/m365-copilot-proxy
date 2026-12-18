import { join } from "node:path";
import { resolveDataDir, resolveProfileRoutingMode, type ProfileConfig, type ProfileRoutingMode } from "./profiles.js";

export const ACCOUNT_PRIVATE_ENV = [
  "M365_AGENT_ID",
  "M365_AUTH_MODE",
  "M365_BROWSER_PROFILE",
  "M365_CACHE_FILE",
  "M365_EDGE_USER_DATA",
  "M365_EMAIL",
  "M365_PASSWORD",
  "M365_MFA_SECRET",
  "M365_OAUTH_TOKEN",
  "M365_PROFILE",
  "M365_SECRETS_FILE",
  "M365_TRANSPORT",
  "M365_CLIENT_SECRET",
  "M365_ACCESS_TOKEN",
  "M365_REFRESH_TOKEN",
  "M365_API_KEY",
] as const;

export const SENSITIVE_ENV_NAME = /(?:^|_)(?:TOKENS?|PASSWORD|PASSWD|SECRETS?|KEYS?|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)(?:_|$)/i;

const GATEWAY_ONLY_PASSTHROUGH = new Set(["M365_USER_POOL_PASSWORD"]);

export function defaultProfileDataDir(name: string): string {
  return `~/.config/opencode-m365/profiles/${name}`;
}

export function profileDataDirOf(name: string, profile: ProfileConfig): string {
  return resolveDataDir(profile.dataDir ?? defaultProfileDataDir(name));
}

export function profilePidFile(name: string, profile: ProfileConfig): string {
  return join(profileDataDirOf(name, profile), "proxy.pid");
}

export function profileLogFile(name: string, profile: ProfileConfig): string {
  return join(profileDataDirOf(name, profile), "proxy.log");
}

export function profileDebugLogFile(name: string, profile: ProfileConfig): string {
  return join(profileDataDirOf(name, profile), "debug.log");
}

export function managedBaseEnvFrom(
  dotenv: Record<string, string> = {},
  processEnv: NodeJS.ProcessEnv = process.env,
  allowGatewaySecrets = false,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(dotenv)) {
    if (!SENSITIVE_ENV_NAME.test(key) || (allowGatewaySecrets && GATEWAY_ONLY_PASSTHROUGH.has(key))) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(processEnv)) {
    if (typeof value !== "string") continue;
    if (!SENSITIVE_ENV_NAME.test(key) || (allowGatewaySecrets && GATEWAY_ONLY_PASSTHROUGH.has(key))) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Construct an isolated child env for a managed profile worker process.
 * Strips inherited credentials and account-private env before merging `profile.env`.
 */
export function buildManagedWorkerEnv(
  name: string,
  profile: ProfileConfig,
  registryFile: string,
  baseEnv: Record<string, string>,
): Record<string, string> {
  const dir = profileDataDirOf(name, profile);
  const env: Record<string, string> = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (SENSITIVE_ENV_NAME.test(key)) env[key] = "";
  }
  for (const key of ACCOUNT_PRIVATE_ENV) env[key] = "";
  Object.assign(env, profile.env ?? {});
  for (const key of Object.keys(env)) {
    if (SENSITIVE_ENV_NAME.test(key)) env[key] = "";
  }
  for (const key of ACCOUNT_PRIVATE_ENV) {
    if (key !== "M365_AGENT_ID" && key !== "M365_TRANSPORT") env[key] = "";
  }
  env.PORT = String(profile.port);
  env.NITRO_PORT = String(profile.port);
  env.HOST = "127.0.0.1";
  env.NITRO_HOST = "127.0.0.1";
  env.M365_ROLE = "worker";
  env.M365_PROFILES_FILE = registryFile;
  env.M365_PROFILE = name;
  env.M365_AVOID_THROTTLING ??= "1";
  env.M365_BACKENDS = "chat";
  env.M365_TRANSPORT ||= "streamhub";
  // Opt-in observability (profile.observe) -> the worker's M365_* flags. Only
  // this profile's worker restarts to pick these up; the active profile is
  // untouched. Nested config keys aren't otherwise passed through to env.
  if (profile.observe) {
    if (profile.observe.accessLog !== undefined) env.M365_ACCESS_LOG = profile.observe.accessLog ? "1" : "0";
    if (profile.observe.probeTransport && profile.observe.probeTransport !== "auto") env.M365_TRANSPORT = profile.observe.probeTransport;
  }
  // Per-profile model policy (profile.modelPolicy) -> the worker's M365_MODEL_* env.
  // Allow/deny globs match the full route id; routes set per-model default suffixes.
  const mp = profile.modelPolicy;
  if (mp) {
    if (mp.allowCredits !== undefined) env.M365_ALLOW_CREDITS = mp.allowCredits ? "1" : "0";
    if (mp.allowMetered !== undefined) env.M365_ALLOW_METERED = mp.allowMetered ? "1" : "0";
    if (mp.deny?.length) env.M365_MODEL_DENY = mp.deny.join(",");
    if (mp.allow?.length) env.M365_MODEL_ALLOW = mp.allow.join(",");
    if (mp.routes && Object.keys(mp.routes).length) {
      env.M365_MODEL_ROUTES = Object.entries(mp.routes).map(([m, s]) => `${m}=${s}`).join(",");
    }
  }
  env.M365_BUDGET_LOGS = profile.env?.M365_BUDGET_LOGS ?? "";
  env.M365_LOG_FILE = profileDebugLogFile(name, profile);
  env.M365_FRAME_DIR = join(dir, "frames");
  env.M365_SECRETS_FILE = join(dir, "secrets.json");
  env.M365_CACHE_FILE = join(dir, "msal-cache.json");
  env.M365_BROWSER_PROFILE = join(dir, "browser-profile");
  delete env.M365_ROUTING_MODE;
  return env;
}

/** Construct an isolated env for the managed gateway router process. */
export function buildManagedGatewayEnv(
  registryFile: string,
  port: number,
  routingMode: ProfileRoutingMode,
  gatewayDir: string,
  baseEnv: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = { ...baseEnv };
  for (const key of ACCOUNT_PRIVATE_ENV) env[key] = "";
  env.PORT = String(port);
  env.NITRO_PORT = String(port);
  env.M365_ROLE = "gateway";
  env.M365_PROFILES_FILE = registryFile;
  env.M365_ROUTING_MODE = resolveProfileRoutingMode(env.M365_ROUTING_MODE, routingMode);
  env.M365_BACKENDS = "chat";
  env.M365_LOG_FILE = join(gatewayDir, "debug.log");
  env.M365_FRAME_DIR = join(gatewayDir, "frames");
  env.M365_AVOID_THROTTLING ??= "1";
  env.HOST = "127.0.0.1";
  env.NITRO_HOST = "127.0.0.1";
  return env;
}
