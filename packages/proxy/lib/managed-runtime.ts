import { existsSync } from "node:fs";
import {
  loadProfileRegistry,
  resolveProfileRoutingMode,
  type ProfileRegistry,
} from "@m365-copilot/proxy-lib";

export type ManagedRuntime =
  | { role: "legacy" }
  | {
      role: "gateway";
      registry: ProfileRegistry;
      routingMode: "fixed" | "auto";
    }
  | {
      role: "worker";
      registry: ProfileRegistry;
      profile: string;
      port: number;
    };

const PROFILE_NAME = /^[A-Za-z0-9._-]+$/;

let initialized: ManagedRuntime | undefined;

function fail(message: string): never {
  throw new Error(`Managed runtime configuration: ${message}`);
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) fail(`${name} is required`);
  return value;
}

function managedRegistry(env: NodeJS.ProcessEnv): ProfileRegistry {
  const path = requiredEnv(env, "M365_PROFILES_FILE");
  if (!existsSync(path)) fail(`profile registry does not exist at ${path}`);

  let registry: ProfileRegistry;
  try {
    registry = loadProfileRegistry(path);
  } catch (error) {
    fail(`profile registry could not be read (${error instanceof Error ? error.message : String(error)})`);
  }

  const profiles = Object.entries(registry.profiles);
  if (profiles.length === 0) fail("profile registry must contain at least one worker");
  const ports = new Set<number>();
  for (const [name, profile] of profiles) {
    if (!PROFILE_NAME.test(name) || name.trim() !== name) fail(`invalid profile name ${JSON.stringify(name)}`);
    if (typeof profile !== "object" || profile === null || Array.isArray(profile)) fail(`profile ${name} must be an object`);
    if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
      fail(`profile ${name} has an invalid port`);
    }
    if (ports.has(profile.port)) fail(`workers share port ${profile.port}`);
    ports.add(profile.port);
  }
  return registry;
}

function workerPort(env: NodeJS.ProcessEnv): number {
  const raw = env.PORT || env.NITRO_PORT;
  if (!raw || !/^\d+$/.test(raw)) fail("worker PORT or NITRO_PORT must be configured");
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("worker listen port is invalid");
  return port;
}

/** Parse the explicit process role and reject incomplete managed deployments. */
export function loadManagedRuntime(env: NodeJS.ProcessEnv = process.env): ManagedRuntime {
  const role = env.M365_ROLE;
  if (role === undefined || role === "legacy") {
    return { role: "legacy" };
  }
  if (role !== "gateway" && role !== "worker") fail('M365_ROLE must be "gateway" or "worker"');

  const registry = managedRegistry(env);
  if (env.M365_BACKENDS !== "chat") fail('managed processes require M365_BACKENDS="chat"');
  if (env.HOST !== "127.0.0.1" || env.NITRO_HOST !== "127.0.0.1") {
    fail("managed processes must bind with HOST=NITRO_HOST=127.0.0.1");
  }
  if (role === "gateway") {
    const routing = registry.routing;
    if (!routing) fail("gateway role requires managed routing configuration");
    try {
      registry.routing = {
        ...routing,
        mode: resolveProfileRoutingMode(env.M365_ROUTING_MODE, routing.mode),
      };
    } catch (error) {
      fail(error instanceof Error ? error.message : "invalid routing mode");
    }
  }
  if (role === "gateway") {
    if (env.M365_PROFILE) fail("gateway role must not set M365_PROFILE");
    return {
      role,
      registry,
      routingMode: registry.routing!.mode ?? "auto",
    };
  }

  const profile = requiredEnv(env, "M365_PROFILE");
  if (!Object.hasOwn(registry.profiles, profile)) fail(`M365_PROFILE ${JSON.stringify(profile)} is not registered`);
  const port = workerPort(env);
  const worker = registry.profiles[profile];
  if (!worker) fail(`M365_PROFILE ${JSON.stringify(profile)} is not registered`);
  if (worker.port !== port) fail(`worker port ${port} does not match profile ${profile}`);
  if (env.M365_TRANSPORT !== "streamhub" && env.M365_TRANSPORT !== "chathub") {
    fail('managed workers require M365_TRANSPORT="streamhub" or "chathub"');
  }
  return {
    role,
    registry,
    profile,
    port,
  };
}

/** Load once during Nitro startup; gateway and worker requests share this validated snapshot. */
export function initializeManagedRuntime(): ManagedRuntime {
  initialized ??= loadManagedRuntime();
  return initialized;
}

export function managedRuntime(): ManagedRuntime {
  return initialized ?? initializeManagedRuntime();
}
