import { createHash } from "node:crypto";
import { budgetConfig, decide, proxyBudgetStatus } from "@m365-copilot/core";

let authReady = false;
let account: string | undefined;
let recharging = false;

export function setWorkerBudgetAccount(tenant: string, user: string): void {
  account = createHash("sha256").update(`${tenant}\0${user}`).digest("hex");
  recharging = false;
}

export function workerRechargeStatus() {
  if (!account) return undefined;
  const cfg = budgetConfig();
  if (!cfg.enabled) return { account, waitMs: 0 };
  const now = Date.now();
  const budget = proxyBudgetStatus(now, cfg);
  const need = recharging && cfg.capacity >= cfg.reserve + 2 ? 2 : 1;
  const decision = decide(budget, need, now, cfg);
  recharging = !decision.ok;
  return { account, waitMs: Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(decision.waitMs)) };
}

export function workerBudgetStatus(): { remaining: number; capacity: number; reserve: number } | undefined {
  if (!account) return undefined;
  const cfg = budgetConfig();
  const now = Date.now();
  const budget = proxyBudgetStatus(now, cfg);
  const decision = decide(budget, 1, now, cfg);
  const remaining = decision.ok ? Math.max(0, Math.floor(budget.level - cfg.reserve)) : 0;
  return { remaining, capacity: cfg.capacity, reserve: cfg.reserve };
}

export function setWorkerAuthReady(ready: boolean): void {
  authReady = ready;
}

export function workerAuthReady(): boolean {
  return authReady;
}
