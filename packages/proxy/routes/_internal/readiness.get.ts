import { enabledBackends } from "@m365-copilot/core";
import { buildChatModelsPayload } from "@m365-copilot/proxy-lib";
import { managedRuntime } from "../../lib/managed-runtime";
import { workerAuthReady, workerBudgetStatus, workerRechargeStatus } from "../../lib/worker-readiness-state";

export default defineEventHandler(() => {
  const runtime = managedRuntime();
  if (runtime.role !== "worker") {
    throw createError({ statusCode: 404, statusMessage: "Not found." });
  }
  const budget = workerBudgetStatus();
  return {
    profile: runtime.profile,
    authReady: workerAuthReady(),
    recharge: workerRechargeStatus(),
    ...(budget ? { budget } : {}),
    capabilities: { backends: enabledBackends(), models: buildChatModelsPayload().data.map(model => model.id) },
  };
});
