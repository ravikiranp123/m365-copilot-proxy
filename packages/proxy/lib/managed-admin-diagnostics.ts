import { loadProfileRegistry } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "./managed-runtime.js";
import { refreshManagedWorkerReadiness } from "./managed-readiness.js";
import { refreshManagedWorkerHealth } from "./managed-worker-health.js";
import { profileHealth } from "../server-profile-state.js";

function runtimeTarget(profile: string) {
  const runtime = managedRuntime();
  if (runtime.role !== "gateway") return undefined;
  const registry = loadProfileRegistry();
  const config = registry.profiles[profile];
  if (!config) return undefined;
  return { profile, port: config.port, models: config.models ?? [] };
}

export interface ManagedAdminProfileDiagnostic {
  readiness: "unknown" | "ready" | "auth-pending" | "unavailable";
  readinessCheckedAt: number | null;
  readinessStale: boolean;
  workerModels: readonly string[];
  authReady: boolean | null;
  proxyHealthy: boolean;
}

const cache = new Map<string, ManagedAdminProfileDiagnostic>();

export async function refreshManagedAdminDiagnosticCache(profiles: readonly string[]): Promise<void> {
  await Promise.all(profiles.map(async (profile) => {
    const target = runtimeTarget(profile);
    if (!target) return;

    const [readiness, proxyHealthy] = await Promise.all([
      refreshManagedWorkerReadiness(target),
      refreshManagedWorkerHealth({ port: target.port }),
    ]);
    profileHealth.ensure(profile, { proxyHealthy: false, models: target.models });
    profileHealth.proxy(profile, proxyHealthy);

    cache.set(profile, {
      readiness: readiness.status,
      readinessCheckedAt: readiness.status === "unavailable" ? null : readiness.checkedAt,
      readinessStale: readiness.status !== "unavailable" && readiness.stale,
      workerModels: readiness.status === "unavailable" ? [] : [...readiness.capabilities.models],
      authReady: readiness.status === "unavailable" ? null : readiness.authReady,
      proxyHealthy,
    });
  }));
}

export function managedWorkerReadinessForProfile(profile: string): ManagedAdminProfileDiagnostic | undefined {
  return cache.get(profile);
}
