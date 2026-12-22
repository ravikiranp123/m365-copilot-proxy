// Priority-access exhaustion (the Opus 5.5 and Sonnet 5.5 daily / weekly caps).
//
// Opus 5.5 and Sonnet 5.5 are metered separately from everything else on this
// API. When a budget runs out M365 does NOT throttle, disengage, or return
// empty — it answers the turn with a plain-text refusal on an ordinary bot
// message, verbatim (Opus):
//
//   "You've used your available priority access to the Opus model for today.
//    You can choose another available model or wait until tomorrow to use the
//    Opus model again."
//
//   "You've used your available priority access to the Opus model for the week.
//    You can choose another available model or wait until Monday to use the
//    Opus model again."
//
// That shape is the hazard: it arrives as a successful turn with content, so
// every existing guard (empty-retry, Disengaged fail-fast, throttle) waves it
// through and the client gets a refusal dressed as an answer — the same class
// of failure as the image-quota text in §14 H14.4. Detect it and surface a 429
// instead, with the reset time so a client can back off rather than retry into
// a wall.
//
// Resets happen at midnight UTC: the daily budget at the next UTC midnight, the
// weekly one at the next UTC Monday ("wait until Monday").

import { currentAccount } from "./account-scope.js";
import { activeWalls, dropWall, ledgerEnabled, readLedger, recordUsage, saveWall } from "./budget-ledger.js";

/** Which budget ran out. */
export type PriorityAccessWindow = "day" | "week";

export interface PriorityAccessExhaustion {
  window: PriorityAccessWindow;
  /** "account": the account's daily turn limit (`TotalTurnDailyQuotaExhausted`),
   *  which refuses every chat model alike; absent: one model's budget. */
  scope?: "account";
  /** Model named in the refusal, when M365 names one (e.g. "Opus"). */
  model?: string;
  /** When the budget refills (midnight UTC / Monday midnight UTC). */
  resetsAt: Date;
  /** The upstream text, verbatim. */
  message: string;
}

// Anchored on "priority access" + a budget window. Deliberately not matching a
// bare "wait until tomorrow": this must not fire on a model *discussing* usage
// limits, only on M365's own refusal.
const PRIORITY_ACCESS_RE =
  /(?:you.?ve|you have)\s+used\s+(?:up\s+)?(?:all\s+of\s+)?your\s+(?:available\s+)?priority\s+access(?:\s+to\s+the\s+(?<model>[\w.\- ]{1,32}?)\s+model)?\s+for\s+(?:the\s+)?(?<window>today|day|week|this\s+week)\b/i;

/** Next midnight UTC strictly after `from`. */
function nextUtcMidnight(from: Date): Date {
  return new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + 1));
}

/** Next Monday 00:00 UTC strictly after `from`. */
function nextUtcMonday(from: Date): Date {
  const daysUntilMonday = ((8 - from.getUTCDay()) % 7) || 7; // Sun=0 → 1, Mon=1 → 7
  return new Date(
    Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + daysUntilMonday),
  );
}

/**
 * Detect M365's priority-access refusal in a bot reply.
 * Returns null for ordinary content — including prose that merely mentions
 * rate limits — so this is safe to run on every turn.
 */
export function parsePriorityAccessExhaustion(
  text: string | null | undefined,
  now: Date = new Date(),
): PriorityAccessExhaustion | null {
  if (!text) return null;
  const m = text.match(PRIORITY_ACCESS_RE);
  if (!m) return null;
  const raw = (m.groups?.window ?? "").toLowerCase();
  const window: PriorityAccessWindow = raw.includes("week") ? "week" : "day";
  return {
    window,
    model: m.groups?.model?.trim() || undefined,
    resetsAt: window === "week" ? nextUtcMonday(now) : nextUtcMidnight(now),
    message: text.trim(),
  };
}

// The openers the refusal can begin with, normalised. Used to hold back the
// HEAD of a live stream just long enough to tell a refusal from an answer:
// on the streaming path deltas are forwarded as they arrive, so without this
// the refusal text reaches the client before the 429 does — the exact confusion
// the 429 exists to prevent, delivered anyway.
const GATE_PHRASES = [
  "you've used your daily chat limit",
  "you have used your daily chat limit",
  "you've used your available priority access",
  "you've used up all of your priority access",
  "you have used your available priority access",
  "you have used up all of your priority access",
];
const GATE_MAX = Math.max(...GATE_PHRASES.map((p) => p.length));

/**
 * Is `text` still a viable prefix of (or already matching) a priority-access
 * refusal? True means "keep buffering, we can't tell yet"; false means "this is
 * ordinary content, stream it". Releases within ~45 chars in the worst case, so
 * the latency cost on a normal turn is one short delta.
 */
export function couldBePriorityAccessPrefix(text: string): boolean {
  const t = text
    .replace(/[\u2018\u2019]/g, "'") // M365 uses curly apostrophes in these strings
    .trimStart()
    .toLowerCase()
    .slice(0, GATE_MAX);
  if (!t) return true; // nothing decisive yet
  return GATE_PHRASES.some((p) => p.startsWith(t) || t.startsWith(p));
}

/** Seconds until the budget refills, for a `Retry-After` header. */
export function secondsUntilReset(
  exhaustion: PriorityAccessExhaustion,
  now: Date = new Date(),
): number {
  return Math.max(1, Math.ceil((exhaustion.resetsAt.getTime() - now.getTime()) / 1000));
}

// --- What the wire says (docs/hypotheses.md §24 F55) -------------------------
//
// Besides the refusal text, M365 states the exhaustion and the allowances
// outright. The refusal turn's final item carries `result: {value:
// "OutOfCredits", message: <the refusal text>, creditScenario: "TotalTurn"}`,
// and every turn on the paid scenario carries `throttling.metering`, a map of
// `{<budget>: {remainingAllowance: n}}`. Each turn of a metered model takes one
// from its daily and its weekly allowance, whatever its size. Included-scenario
// turns carried no `metering` in October (Opus 4.8 and Sonnet 4.6 aren't
// metered); in November a premium account's carry GPT-6.2 Sol's keys (below).

/** A separately metered model's priority-access budget. */
export type MeteredBudget = "opus" | "sonnet-5.5" | "gpt-6.1-sol" | "gpt-6.2-sol" | "gpt-6.3-astra";

/**
 * Where each budget sits in `throttling.metering`, and what to call it.
 * - Opus 5.5: `ClaudeOpusQuery75` is the weekly allowance (75, from the Monday
 *   reset) and `ClaudeOpusQueryDaily` the daily one (40) (§24 F55).
 * - Sonnet 5.5: `ClaudeSonnet55QueryDaily` (80) and `ClaudeSonnet55QueryWeekly`
 *   (150), read 79/149 after the first turn (§26). Sonnet 5 lowers neither.
 * - GPT-6.1 Sol: `GPT61SolQueryDaily` (40) and `GPT61SolQueryWeekly` (75). On
 *   a premium account paid-scenario turns lowered them and included-scenario
 *   turns didn't (§27 F67, Oct 6); on 2026-11-28 a StreamHub `officeweb` turn
 *   lowered both by 1 too, and an included-scenario turn still didn't (§66 F188).
 * - GPT-6.2 Sol: `GPT62SolQueryDaily` (40) and `GPT62SolQueryWeekly` (75), in
 *   the paid scenario's map since at least Nov 18 (§45 F121), and in a premium account's
 *   included-scenario maps too (§61 F167). On a premium account on 2026-11-28 a
 *   `Gpt_62_Sol_Reasoning` turn lowered both by 1 on each route tried, the
 *   included scenario's too (§66 F186; re-confirmed 2026-12-15 at n=12 across
 *   both scenarios, §72 F209, and `gpt-6.2-sol` now routes on the paid scenario
 *   for its `2026-06` model).
 * - GPT-6.3 Astra: `GPT63AstraQueryDaily` and `GPT63AstraQueryWeekly`, both 0
 *   in a non-premium account's map on 2026-12-14, where the model is refused
 *   (`PremiumModelUnavailableForLicense`). A premium account's maps had neither
 *   key that day, and its turns on each route lowered no key (§70 F196).
 * Other accounts haven't been read (H66a), so `meteredBudgetOf` maps no model
 * to the GPT-6.x Sol budgets, and none to GPT-6.3 Astra's, whose turns lowered
 * nothing where they were served: these three are here for `usage` and
 * `scripts/metering.mjs`.
 */
// `dailyCap` / `weeklyCap` are the `…Word` keys: each budget's full allowance.
// They held 40/75 (Opus, Sols) and 80/150 (Sonnet 5.5) on three accounts on
// 2026-12-22 while the remaining keys differed (Opus weekly 0 and 46 left, GPT-6.2
// Sol 38/73), and 0 where the account is billed in credits (GPT-6.3 Astra).
export const METERED_BUDGETS: Readonly<Record<MeteredBudget, { label: string; usageKey: string; daily: string; weekly: string; dailyCap: string; weeklyCap: string }>> = {
  opus: { label: "Opus", usageKey: "opus", daily: "ClaudeOpusQueryDaily", weekly: "ClaudeOpusQuery75", dailyCap: "ClaudeOpusQueryDailyWord", weeklyCap: "ClaudeOpusQueryWeeklyWord" },
  "sonnet-5.5": { label: "Sonnet 5.5", usageKey: "sonnet55", daily: "ClaudeSonnet55QueryDaily", weekly: "ClaudeSonnet55QueryWeekly", dailyCap: "ClaudeSonnet55DailyWord", weeklyCap: "ClaudeSonnet55WeeklyWord" },
  "gpt-6.1-sol": { label: "GPT-6.1 Sol", usageKey: "gpt61sol", daily: "GPT61SolQueryDaily", weekly: "GPT61SolQueryWeekly", dailyCap: "GPT61SolQueryDailyWord", weeklyCap: "GPT61SolQueryWeeklyWord" },
  "gpt-6.2-sol":{ label: "GPT-6.2 Sol", usageKey: "gpt62sol", daily: "GPT62SolQueryDaily", weekly: "GPT62SolQueryWeekly", dailyCap: "GPT62SolQueryDailyWord", weeklyCap: "GPT62SolQueryWeeklyWord" },
  "gpt-6.3-astra": { label: "GPT-6.3 Astra", usageKey: "gpt63astra", daily: "GPT63AstraQueryDaily", weekly: "GPT63AstraQueryWeekly", dailyCap: "GPT63AstraQueryDailyWord", weeklyCap: "GPT63AstraQueryWeeklyWord" },
};

/** One budget's full daily/weekly allowance (the `…Word` keys), when reported. */
export function meteredCapacity(
  metering: Record<string, number> | null | undefined,
  budget: MeteredBudget,
): { daily?: number; weekly?: number } | null {
  if (!metering) return null;
  const daily = metering[METERED_BUDGETS[budget].dailyCap];
  const weekly = metering[METERED_BUDGETS[budget].weeklyCap];
  if (daily === undefined && weekly === undefined) return null;
  return { ...(daily !== undefined ? { daily } : {}), ...(weekly !== undefined ? { weekly } : {}) };
}

/** `throttling.metering` as `{budget: remainingAllowance}`; null when absent or empty. */
export function parseMetering(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = (v as { remainingAllowance?: unknown } | null)?.remainingAllowance;
    if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

/** One budget's allowances in a metering map, when it has them. */
export function meteredAllowance(
  metering: Record<string, number> | null | undefined,
  budget: MeteredBudget,
): { daily?: number; weekly?: number } | null {
  if (!metering) return null;
  const daily = metering[METERED_BUDGETS[budget].daily];
  const weekly = metering[METERED_BUDGETS[budget].weekly];
  if (daily === undefined && weekly === undefined) return null;
  return { ...(daily !== undefined ? { daily } : {}), ...(weekly !== undefined ? { weekly } : {}) };
}

/**
 * The exhaustion a turn reports, from its final `result` and/or its text.
 * `OutOfCredits` is authoritative even if the refusal is ever reworded; the
 * text alone still counts (older builds, and the result is missing on some
 * paths). Null for an ordinary turn.
 */
export function priorityAccessExhaustionOf(
  result: { value: string; message?: string; errorCode?: string; creditScenario?: string } | null | undefined,
  text: string | null | undefined,
  now: Date = new Date(),
): PriorityAccessExhaustion | null {
  const daily = dailyTurnLimitOf(result, text, now);
  if (daily) return daily;
  const fromText = parsePriorityAccessExhaustion(result?.message, now) ?? parsePriorityAccessExhaustion(text, now);
  if (fromText) return fromText;
  if (result?.value !== "OutOfCredits") return null;
  const message = (result.message ?? text ?? "").trim() || "OutOfCredits";
  const window: PriorityAccessWindow = /\bweek|monday/i.test(message) ? "week" : "day";
  return { window, resetsAt: window === "week" ? nextUtcMonday(now) : nextUtcMidnight(now), message };
}

// --- The account's daily turn limit (docs/m365-copilot-api.md §7) ----------
//
// A non-premium account has a daily turn allowance across every model
// (`TotalTurnUsageDaily` in `throttling.metering`), reset at 00:00 UTC. Its size
// differs between accounts: 50 on the Basic account the usage-limit study ran
// on, 999 on a non-premium account in another tenant (docs/hypotheses.md §61
// F167). A premium account reports none. Past it M365 refuses each turn from
// `BotConnection` with `result: {value: "OutOfCredits", errorCode:
// "TotalTurnDailyQuotaExhausted", creditScenario: "TotalTurn"}` and the text
// "You've used your daily chat limit. Please try again tomorrow." On the
// study's account it refused every chat model alike, so it is remembered for
// the whole account, and no fallback model helps. Image generation still
// worked past it.

/** Key the account-wide daily turn limit is remembered under. */
export const DAILY_TURN_LIMIT_KEY = "account:total-turn-daily";

const DAILY_LIMIT_RE = /(?:you.?ve|you have)\s+used\s+your\s+daily\s+chat\s+limit/i;

function dailyTurnLimitOf(
  result: { value: string; message?: string; errorCode?: string } | null | undefined,
  text: string | null | undefined,
  now: Date,
): PriorityAccessExhaustion | null {
  const byCode = result?.value === "OutOfCredits" && result.errorCode === "TotalTurnDailyQuotaExhausted";
  // The refusal has always come with its errorCode, on Chathub and StreamHub. The
  // text alone counts only when the turn didn't succeed: an answer that quotes the
  // refusal (a tool call that edits this file, say) would otherwise 429 every
  // chat model until 00:00 UTC, which is most of a day on a 999-turn account.
  const byText = result?.value !== "Success" && !result?.errorCode && DAILY_LIMIT_RE.test(result?.message ?? text ?? "");
  if (!byCode && !byText) return null;
  const message = (result?.message ?? text ?? "").trim() || "TotalTurnDailyQuotaExhausted";
  return { window: "day", scope: "account", resetsAt: nextUtcMidnight(now), message };
}

// --- Remembering it ----------------------------------------------------------
//
// Once a metered turn has been refused, every further turn on that budget until
// the reset is refused too. Each of those refusals still starts an M365 turn,
// often in a fresh conversation — the thread budget the account throttles on
// (F13) — so the proxy answers them itself until the reset. One process serves
// one account, so this is per-account knowledge. Kept per budget: an Opus wall
// says nothing about Sonnet 5.5's. A model not known to be metered that gets an
// `OutOfCredits` anyway is remembered under its model ID.
const exhaustions = new Map<string, PriorityAccessExhaustion>();

// Walls are per account: one profile's exhausted Opus budget says nothing about
// another's. The key is scoped by the current profile name (the default account
// outside any profile), so move-on-exhaustion can check a sibling profile's
// budget by running the lookup inside its scope.
const scopedKey = (key: string) => `${currentAccount().name}\u0000${key}`;

// Walls persisted in each profile's budget ledger (budget-ledger.ts) are loaded
// once per account, so a restart doesn't forget a refusal and re-hit the wall.
const hydrated = new Set<string>();
function hydrate(now: Date): void {
  const scope = currentAccount();
  if (hydrated.has(scope.name)) return;
  hydrated.add(scope.name);
  for (const [key, w] of Object.entries(activeWalls(readLedger(scope), now))) {
    const scoped = `${scope.name}\u0000${key}`;
    if (!exhaustions.has(scoped)) {
      exhaustions.set(scoped, {
        window: w.window,
        ...(w.scope ? { scope: w.scope } : {}),
        ...(w.model ? { model: w.model } : {}),
        resetsAt: new Date(w.resetsAt),
        message: w.message,
      });
    }
  }
}

/** Record that the budget under `key` (a MeteredBudget, or a model ID) ran out.
 *  Also persisted to the profile's budget ledger (profiles only). */
export function notePriorityAccessExhausted(key: string, e: PriorityAccessExhaustion, now: Date = new Date()): void {
  hydrate(now);
  const scoped = scopedKey(key);
  const known = exhaustions.get(scoped);
  if (!known || e.resetsAt > known.resetsAt || known.resetsAt <= now) {
    exhaustions.set(scoped, e);
    saveWall(currentAccount(), key, e, now);
  }
}

/** The recorded exhaustion under `key`, while it lasts; null once its reset has passed. */
export function activePriorityAccessExhaustion(key: string, now: Date = new Date()): PriorityAccessExhaustion | null {
  hydrate(now);
  const scoped = scopedKey(key);
  const known = exhaustions.get(scoped);
  if (known && known.resetsAt <= now) exhaustions.delete(scoped);
  return exhaustions.get(scoped) ?? null;
}

/** The message suffix of a wall recorded from a metering reading (not a refusal). */
const METERING_WALL = "(metering)";

/**
 * A metering reading that shows a budget's daily allowance at 0 is a wall
 * before M365 refuses a turn: record it, so routing moves off this profile
 * before spending a request on the refusal. The weekly allowance at 0 is not: a
 * profile whose week is spent is still served while it has some of today's left,
 * so only a reading with no daily figure walls on weekly 0. A reading with some
 * of today's left lifts a wall an earlier reading recorded; a refusal's wall
 * stays. Also counts spend in the profile's budget ledger. Profiles-only side
 * effects live in budget-ledger.ts.
 */
export function noteMeteringReading(metering: Record<string, number> | null | undefined, now: Date = new Date()): void {
  if (!metering || !ledgerEnabled()) return;
  const readings: Record<string, { daily?: number; weekly?: number }> = {};
  for (const [budget, { label }] of Object.entries(METERED_BUDGETS)) {
    const left = meteredAllowance(metering, budget as MeteredBudget);
    if (!left) continue;
    readings[budget] = left;
    if (left.daily === 0) {
      notePriorityAccessExhausted(budget, { window: "day", model: label, resetsAt: nextUtcMidnight(now), message: `${label} daily priority access at 0 ${METERING_WALL}` }, now);
    } else if (left.daily === undefined && left.weekly === 0) {
      notePriorityAccessExhausted(budget, { window: "week", model: label, resetsAt: nextUtcMonday(now), message: `${label} weekly priority access at 0 ${METERING_WALL}` }, now);
    } else if (left.daily !== undefined) {
      liftMeteringWall(budget, now);
    }
  }
  recordUsage(currentAccount(), readings, now);
}

/** Drop the wall under `key` when a metering reading recorded it. */
function liftMeteringWall(key: string, now: Date): void {
  hydrate(now);
  const scoped = scopedKey(key);
  if (!exhaustions.get(scoped)?.message.endsWith(METERING_WALL)) return;
  exhaustions.delete(scoped);
  dropWall(currentAccount(), key, now);
}

/** Forget it. For tests. */
export function resetPriorityAccessState(): void {
  exhaustions.clear();
  hydrated.clear();
}
