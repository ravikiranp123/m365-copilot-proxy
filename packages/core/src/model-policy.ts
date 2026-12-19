// Per-profile model policy: cost-tier filtering, route-level allow/deny, and
// per-model default routing (§71 config work). Driven by a single JSON env
// M365_MODEL_POLICY (profiles.json `modelPolicy` -> buildManagedWorkerEnv), no
// request headers. Allow/deny rules match on the DECOMPOSED route axes
// { model, transport, scenario, agent, tier } rather than a flattened string,
// so a rule can target a transport/scenario combo (deny opus-5.5 on chathub)
// without encoding the suffix grammar or caring about suffix order.

import { type AgentOverride, type ScenarioOverride, type TransportOverride, modelUsesCredits, resolveModelRoute } from "./backends.js";
import { meteredBudgetOf } from "./copilot.js";

/**
 * What a route costs the account per turn:
 * - `credit`: real Copilot credits (Astra, cowork/code, and Fable — which on
 *   every account we read serves a GPT-5 impostor on the free scenarios and only
 *   reaches the real credit-billed backend on paid, §71 F71.1-F71.3). Filterable.
 * - `metered`: a daily/weekly priority-access budget that replenishes (Opus 5.5,
 *   Sonnet 5.5, GPT-6.x Sol on paid). NOT filtered by the credit flag.
 * - `free`: neither (Opus 4.8, Sonnet 5, included GPT).
 * The metered/free split is route-dependent (the same model is free on included,
 *   metered on paid), so pass the scenario override.
 */
export type CostTier = "free" | "metered" | "credit";

export function costTier(model: string, scenarioOverride?: ScenarioOverride): CostTier {
  // Credits win. Fable is `credit` unconditionally: its free included/default
  // routes are a GPT-5 impostor (not a cheap Fable), so surfacing them as `free`
  // would be misleading — real Fable only exists behind paid+credits (§71).
  if (modelUsesCredits(model)) return "credit";
  // meteredBudgetOf only returns a budget under the paid scenario; pass the override.
  const budget = scenarioOverride === "paid" || scenarioOverride === undefined
    ? meteredBudgetOf(model, scenarioOverride)
    : null;
  return budget ? "metered" : "free";
}

/** A route selector: any subset of axes; an omitted field is a wildcard.
 *  `model` is a glob over the base id; the rest are exact matches on the route's
 *  override (a bare id with no such suffix has that axis undefined — so a
 *  transport selector only matches a route that actually names a transport). */
export interface RouteSelector {
  model?: string;
  transport?: TransportOverride;
  scenario?: ScenarioOverride;
  agent?: AgentOverride;
  tier?: CostTier;
}

/** One allow or deny rule. Deny wins; if any allow rule exists a route must
 *  match at least one of them. */
export interface PolicyRule {
  deny?: RouteSelector;
  allow?: RouteSelector;
}

/** A per-model default route applied to a bare id. The requester's own suffixes win. */
export interface DefaultRoute {
  transport?: TransportOverride;
  agent?: AgentOverride;
  scenario?: ScenarioOverride;
}

/** A profile's model policy (profiles.json `modelPolicy`, serialized to M365_MODEL_POLICY). */
export interface ModelPolicy {
  /** Allow credit-billed routes. Default FALSE — credit-safe unless opted in. */
  allowCredits: boolean;
  /** Allow metered daily-budget routes. Default TRUE — daily limits are fine. */
  allowMetered: boolean;
  /** Ordered allow/deny rules over the route axes. */
  rules: PolicyRule[];
  /** Per-model default route for a bare id, e.g. {"claude-auto":{transport,scenario}}. */
  routes: Record<string, DefaultRoute>;
}

export const DEFAULT_POLICY: ModelPolicy = { allowCredits: false, allowMetered: true, rules: [], routes: {} };

export function parseModelPolicy(env: NodeJS.ProcessEnv = process.env): ModelPolicy {
  let raw: Partial<ModelPolicy> = {};
  if (env.M365_MODEL_POLICY) {
    try {
      const parsed = JSON.parse(env.M365_MODEL_POLICY);
      if (parsed && typeof parsed === "object") raw = parsed;
    } catch {
      // A malformed policy must not silently widen access; fall back to the
      // credit-safe default rather than an empty permissive one.
    }
  }
  return {
    allowCredits: typeof raw.allowCredits === "boolean" ? raw.allowCredits : false,
    allowMetered: typeof raw.allowMetered === "boolean" ? raw.allowMetered : true,
    rules: Array.isArray(raw.rules) ? raw.rules : [],
    routes: raw.routes && typeof raw.routes === "object" ? raw.routes : {},
  };
}

/** Case-insensitive glob (`*` and `?`) over a whole string. */
function globMatch(pattern: string, s: string): boolean {
  const rx = new RegExp(
    "^" + pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
  );
  return rx.test(s.toLowerCase());
}

/** The decomposed axes a rule matches against. */
interface RouteAxes {
  base: string;
  transport?: TransportOverride;
  scenario?: ScenarioOverride;
  agent?: AgentOverride;
  tier: CostTier;
}

function routeAxes(fullId: string): RouteAxes {
  // resolveModelRoute recovers the clean base from a decorated catalog id
  // (`gpt-6.2-astra(chat)_272k_credit` -> `gpt-6.2-astra`) and a route-variant id
  // (`claude-opus-5.5-chathub-paid`) alike, and parses the suffix overrides. A
  // non-chat backend (cowork/code) always spends credits.
  const r = resolveModelRoute(fullId.trim());
  const tier: CostTier = r.backend !== "chat" ? "credit" : costTier(r.model, r.scenarioOverride);
  return { base: r.model, transport: r.transportOverride, scenario: r.scenarioOverride, agent: r.agentOverride, tier };
}

function selectorMatches(sel: RouteSelector, a: RouteAxes): boolean {
  if (sel.model && !globMatch(sel.model, a.base)) return false;
  if (sel.transport && sel.transport !== a.transport) return false;
  if (sel.scenario && sel.scenario !== a.scenario) return false;
  if (sel.agent && sel.agent !== a.agent) return false;
  if (sel.tier && sel.tier !== a.tier) return false;
  return true;
}

/**
 * Apply a profile's per-model default route to a BARE requested id (one carrying
 * no transport/agent/scenario suffix). An explicit suffix from the requester
 * means "I chose the route", so the default is skipped. Returns the id unchanged
 * when no default applies.
 */
export function applyDefaultRoute(requested: string, policy: ModelPolicy): string {
  const route = resolveModelRoute(requested.trim());
  if (route.backend !== "chat" || route.transportOverride || route.agentOverride || route.scenarioOverride) return requested; // requester already chose
  const d = policy.routes[route.model];
  if (!d) return requested;
  return [route.model, d.transport, d.agent, d.scenario].filter(Boolean).join("-");
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

/** Whether a profile's policy permits this (already route-defaulted) id. */
export function policyAllows(fullId: string, policy: ModelPolicy): PolicyDecision {
  const id = fullId.trim();
  const a = routeAxes(id);
  for (const rule of policy.rules) {
    if (rule.deny && selectorMatches(rule.deny, a)) return { allowed: false, reason: `${id} is denied by this profile's model policy.` };
  }
  const allowRules = policy.rules.filter((r) => r.allow).map((r) => r.allow!);
  if (allowRules.length > 0 && !allowRules.some((sel) => selectorMatches(sel, a))) {
    return { allowed: false, reason: `${id} matches no allow rule in this profile's model policy.` };
  }
  if (a.tier === "credit" && !policy.allowCredits) return { allowed: false, reason: `${id} spends Copilot credits and this profile sets allowCredits=false.` };
  if (a.tier === "metered" && !policy.allowMetered) return { allowed: false, reason: `${id} spends a priority-access budget and this profile sets allowMetered=false.` };
  return { allowed: true };
}

/** Evaluate discovery against the same effective route as execution, keeping public ids. */
export function filterCatalog(ids: string[], policy: ModelPolicy): string[] {
  return ids.filter((id) => policyAllows(applyDefaultRoute(id, policy), policy).allowed);
}
