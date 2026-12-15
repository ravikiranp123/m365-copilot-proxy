import { enabledBackends, getAvailableModels } from "@m365-copilot/core";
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
    capabilities: { backends: enabledBackends(), models: getAvailableModels() },
  };
});
