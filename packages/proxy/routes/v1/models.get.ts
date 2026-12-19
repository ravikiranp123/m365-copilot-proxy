import { buildModelsPayload, loadProfileRegistry, localProfileName } from "@m365-copilot/proxy-lib";
import { resolveModelsPayload } from "../../lib/route-target";
import { discoverManagedModels } from "../../lib/managed-models";
import { managedProfileControls } from "../../lib/managed-profile-controls";
import { managedRuntime } from "../../lib/managed-runtime";
import { profileHealth, managedWorkerReadiness } from "../../server-profile-state";

export default defineEventHandler(async () => {
  const runtime = managedRuntime();
  if (runtime.role === "gateway") {
    const registry = loadProfileRegistry();
    return discoverManagedModels(registry, runtime.routingMode,
      managedWorkerReadiness, profile => managedProfileControls().availableForNewThreads(profile));
  }
  const payload = resolveModelsPayload(await buildModelsPayload());
  const local = localProfileName();
  if (local) {
    profileHealth.proxy(local, true);
    profileHealth.observeModels(local, payload.data.map((model) => model.id));
  }
  return payload;
});
