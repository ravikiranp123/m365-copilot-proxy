import { parseModelPolicy, applyDefaultRoute, policyAllows } from "@m365-copilot/core";
import type { ModelsPayload, ProfileRegistry } from "@m365-copilot/proxy-lib";
import type { ManagedWorkerReadinessClient } from "./managed-readiness.js";
import { MANAGED_WORKER_HEADERS } from "./managed-worker-transport.js";

/** Discover only approved routes from authenticated, available loopback workers. */
export async function discoverManagedModels(
  registry: ProfileRegistry,
  mode: "auto" | "fixed",
  readiness: Pick<ManagedWorkerReadinessClient, "check">,
  enabled: (profile: string) => boolean,
  fetcher: typeof fetch = fetch,
): Promise<ModelsPayload> {
  const observations = [];
  const recharging = new Set<string>();
  for (const [name, profile] of Object.entries(registry.profiles)) {
    if (!enabled(name)) continue;
    const state = await readiness.check({ profile: name, port: profile.port });
    if (state.status !== "ready" || !state.authReady || state.stale || !state.capabilities.backends.includes("chat")) continue;
    if (state.recharge && state.recharge.waitMs > 0) recharging.add(state.recharge.account);
    observations.push({ name, profile, state });
  }
  const models = new Map<string, ModelsPayload["data"][number]>();
  for (const { name, profile, state } of observations) {
    if (state.recharge && recharging.has(state.recharge.account)) continue;
    let payload: ModelsPayload;
    try {
      const response = await fetcher(`http://127.0.0.1:${profile.port}/_internal/models`, {
        headers: { [MANAGED_WORKER_HEADERS.profile]: name },
        signal: AbortSignal.timeout(1_000), redirect: "error",
      });
      if (!response.ok) continue;
      const value = await response.json();
      if (!value || value.object !== "list" || !Array.isArray(value.data) ||
          !value.data.every((model: unknown) => model && typeof model === "object" && "id" in model && typeof model.id === "string")) continue;
      payload = value;
    } catch {
      // A worker that disappeared or failed discovery must not leave ghost models.
      continue;
    }
    const supported = new Set(state.capabilities.models);
    const policy = parseModelPolicy(profile.modelPolicy
      ? { M365_MODEL_POLICY: JSON.stringify(profile.modelPolicy) }
      : {});
    for (const model of payload.data) {
      if (model.id.includes("(") || model.id.includes("/") || !supported.has(model.id) ||
          !policyAllows(applyDefaultRoute(model.id, policy), policy).allowed) continue;
      const id = mode === "fixed" ? `${name}/${model.id}` : model.id;
      if (!models.has(id)) models.set(id, mode === "fixed"
        ? { ...model, id, owned_by: `microsoft/${name}` }
        : model);
    }
  }
  return { object: "list", data: [...models.values()] };
}
