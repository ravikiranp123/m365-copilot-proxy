// Per-profile model policy: cost-tier filtering, route-level allow/deny, and
// per-model default routing (§71 config work). One mechanism, because "deny
// opus-5.5 on chathub" means allow/deny must match the FULL route id (model +
// -chathub/-streamhub/-native/-agentless/-included/-paid suffixes), the same
// granularity a per-model default route sets. Everything is env-driven
// (profiles.json -> buildManagedWorkerEnv), no request headers.

import { modelUsesCredits, parseRouteSuffixes } from "./backends.js";
import { getToneForModel } from "./copilot.js";
import { meteredBudgetOf } from "./copilot.js";

/**
 * What a route costs the account per turn:
 * - `credit`: real Copilot credits (Astra, cowork/code, paid Fable). Filterable.
 * - `metered`: a daily/weekly priority-access budget that replenishes (Opus 5.5,
 *   Sonnet 5.5, GPT-6.x Sol on paid). NOT filtered by the credit flag.
 * - `free`: neither (Opus 4.8, Sonnet 5, included GPT).
 * The tier is route-dependent: the same model is `free` on the included scenario
 * and `metered`/`credit` on the paid one (§71 F71.x), so pass the scenario override.
 */
export type CostTier = "free" | "metered" | "credit";

export function costTier(model: string, scenarioOverride?: "included" | "paid" | "officeweb"): CostTier {
  // Credits win: a credit-billed model stays credit whatever the budget says.
  // Fable only bills credits on the paid scenario; on included it's the free impostor.
  if (modelUsesCredits(model)) {
    if (getToneForModel(model) === "Claude_Fable") return scenarioOverride === "paid" ? "credit" : "free";
    return "credit";
  }
  // meteredBudgetOf only returns a budget under the paid scenario; pass the override.
  const budget = scenarioOverride === "paid" || scenarioOverride === undefined
    ? meteredBudgetOf(model, scenarioOverride)
    : null;
  return budget ? "metered" : "free";
}

/** A profile's model policy, parsed from its M365_MODEL_* env. */
export interface ModelPolicy {
  /** Allow credit-billed routes. Default true. From M365_ALLOW_CREDITS. */
  allowCredits: boolean;
  /** Allow metered (daily-budget) routes. Default true — daily limits are fine. From M365_ALLOW_METERED. */
  allowMetered: boolean;
  /** Deny globs matched against the full requested route id. From M365_MODEL_DENY (comma list). */
  deny: string[];
  /** Allow globs; when non-empty, a route must match one. From M365_MODEL_ALLOW. */
  allow: string[];
  /** Per-model default suffix applied to a bare id, e.g. {"claude-opus-5.5":"streamhub-agentless-paid"}.
   *  From M365_MODEL_ROUTES (`model=suffix,model=suffix`). The requester's explicit suffixes still win. */
  routes: Record<string, string>;
}

function boolEnv(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  const s = v.trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "no") return false;
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true;
  return dflt;
}

function list(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function parseModelPolicy(env: NodeJS.ProcessEnv = process.env): ModelPolicy {
  const routes: Record<string, string> = {};
  for (const pair of list(env.M365_MODEL_ROUTES)) {
    const eq = pair.indexOf("=");
    if (eq > 0) routes[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim().replace(/^-+/, "");
  }
  return {
    allowCredits: boolEnv(env.M365_ALLOW_CREDITS, true),
    allowMetered: boolEnv(env.M365_ALLOW_METERED, true),
    deny: list(env.M365_MODEL_DENY),
    allow: list(env.M365_MODEL_ALLOW),
    routes,
  };
}

/** Case-insensitive glob (`*` and `?`) over a whole string. */
function globMatch(pattern: string, s: string): boolean {
  const rx = new RegExp(
    "^" + pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
  );
  return rx.test(s.toLowerCase());
}

/**
 * Apply a profile's per-model default route to a BARE requested id (one carrying
 * no transport/agent/scenario suffix). An explicit suffix from the requester
 * means "I chose the route", so the default is skipped. Returns the id unchanged
 * when no default applies.
 */
export function applyDefaultRoute(requested: string, policy: ModelPolicy): string {
  const { base, transportOverride, agentOverride, scenarioOverride } = parseRouteSuffixes(requested.trim());
  if (transportOverride || agentOverride || scenarioOverride) return requested; // requester already chose
  const suffix = policy.routes[base];
  return suffix ? `${base}-${suffix}` : requested;
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

/** Whether a profile's policy permits this (already route-defaulted) id. */
export function policyAllows(fullId: string, policy: ModelPolicy): PolicyDecision {
  const id = fullId.trim();
  if (policy.deny.some((g) => globMatch(g, id))) return { allowed: false, reason: `${id} is denied by this profile's M365_MODEL_DENY.` };
  if (policy.allow.length > 0 && !policy.allow.some((g) => globMatch(g, id))) return { allowed: false, reason: `${id} is not in this profile's M365_MODEL_ALLOW.` };
  const { base, scenarioOverride } = parseRouteSuffixes(id);
  const tier = costTier(base, scenarioOverride);
  if (tier === "credit" && !policy.allowCredits) return { allowed: false, reason: `${id} spends Copilot credits and M365_ALLOW_CREDITS=0.` };
  if (tier === "metered" && !policy.allowMetered) return { allowed: false, reason: `${id} spends a priority-access budget and M365_ALLOW_METERED=0.` };
  return { allowed: true };
}

/** Filter a list of advertised model ids for the catalog, by the same policy. */
export function filterCatalog(ids: string[], policy: ModelPolicy): string[] {
  return ids.filter((id) => policyAllows(id, policy).allowed);
}
