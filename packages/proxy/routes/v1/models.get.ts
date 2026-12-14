import { buildChatModelsPayload, buildModelsPayload, loadProfileRegistry, localProfileName } from "@m365-copilot/proxy-lib";
import { resolveAutoModelsPayload, resolveFixedModelsPayload, resolveModelsPayload } from "../../lib/route-target";
import { managedRuntime } from "../../lib/managed-runtime";
import { profileHealth } from "../../server-profile-state";

export default defineEventHandler(async () => {
  const runtime = managedRuntime();
  if (runtime.role === "gateway") {
    const registry = loadProfileRegistry();
    const payload = buildChatModelsPayload();
    return runtime.registry.routing?.mode === "auto"
      ? resolveAutoModelsPayload(payload, registry)
      : resolveFixedModelsPayload(payload, registry);
  }
  const payload = resolveModelsPayload(await buildModelsPayload());
  const local = localProfileName();
  if (local) {
    profileHealth.proxy(local, true);
    profileHealth.observeModels(local, payload.data.map((model) => model.id));
  }
  return payload;
});
