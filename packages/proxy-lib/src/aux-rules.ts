// Auxiliary-request rules, loaded from a user file.
//
// Some harnesses fire requests that reuse the live session (same opener, same
// tools, same session key) but are NOT part of the real conversation: omp's
// composer predictions and prompt-cache warms, another harness's title or
// suggestion calls. Served on the session's own (possibly metered) model they
// open a fresh thread per session with the whole history. These rules recognise
// them so the handler can serve them on a small shared pool instead.
//
// The rules live in a user file (M365_AUX_RULES_FILE, else
// <configDir>/aux-rules.json) so new harnesses can be added without a code
// change. No marker strings live in the code. Missing file ⇒ the feature is
// dormant.
//
// Shape:
//   {
//     "omp": {
//       "enabled": true,
//       "fullContext": false,            // entry-level default for its rules
//       "rules": [
//         { "name": "composer-prediction", "contains": "<composer-prediction>" },
//         { "name": "recap", "contains": "Ephemeral side-channel turn",
//           "notContains": "Only these tools run this turn", "fullContext": true }
//       ]
//     }
//   }
// Top-level key = label (shown in logs). A rule is an AND of conditions applied
// to ONE message's text; rules within an entry are OR; the first matching rule
// wins. Each rule may carry `name` (shown in logs), `enabled` (default true),
// `fullContext` (default: the entry's, else false), `sideTurn` (a request-level
// structural check, below), `route` (default true;
// false ⇒ a match keeps the request on its main thread and stops matching, so
// a narrow exclusion can sit above a broad catch-all) and `note`
// (documentation only, ignored by the matcher).

import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, createLogger, getMessageContent, type EnvLike, type Message } from "@m365-copilot/core";

const log = createLogger("aux-rules");

/** Which message(s) of a request a rule looks at. */
export type AuxScope = "last-user" | "system" | "last";

/** A single compiled rule: an AND of the conditions below, all tested against
 *  ONE message's trimmed text (plus the request-level `tools` check). */
export interface CompiledRule {
  /** Shown in logs (`<label>/<name>`); falls back to the rule's index. */
  name: string;
  contains?: string;
  notContains?: string;
  startsWith?: string;
  endsWith?: string;
  regex?: RegExp;
  in: AuxScope;
  /** When set, the request must (true) or must not (false) carry a non-empty
   *  tools array. Omitted ⇒ not checked. */
  tools?: boolean;
  /** When set, the request must be a harness side turn by its structure, not
   *  its text (sideTurnShape): a system/developer message containing this
   *  string, or a `<system-reminder>` user message containing it right before
   *  the last user message. A user can paste any marker into their own turn,
   *  but can't add a system message or a second consecutive user message. */
  sideTurn?: string;
  /** Serve this request with the whole conversation, not a short window. */
  fullContext: boolean;
  /** false ⇒ a match keeps the request on the main thread (stops matching). */
  route: boolean;
}

/** One labelled entry: its rules are OR-ed. */
export interface AuxRuleSet {
  label: string;
  rules: CompiledRule[];
}

/** What a match returns: the entry label, the rule's display name, and whether
 *  the request should be served with the whole conversation. */
export interface AuxMatch {
  label: string;
  rule: string;
  fullContext: boolean;
}

/** The minimal request shape a rule is matched against. */
export interface AuxMatchRequest {
  messages: Message[];
  tools?: unknown;
}

/** Keys a rule object may carry. Anything else ⇒ the rule is dropped. */
const KNOWN_KEYS: Record<string, true> = {
  name: true,
  enabled: true,
  fullContext: true,
  route: true,
  note: true,
  contains: true,
  notContains: true,
  startsWith: true,
  endsWith: true,
  regex: true,
  flags: true,
  in: true,
  tools: true,
  sideTurn: true,
};
/** The text conditions; a rule needs at least one. */
const TEXT_KEYS = ["contains", "notContains", "startsWith", "endsWith", "regex"] as const;
const SCOPES: AuxScope[] = ["last-user", "system", "last"];

/** The path of the aux-rules file: M365_AUX_RULES_FILE, else <configDir>/aux-rules.json. */
export function auxRulesFile(env: EnvLike = process.env): string {
  return env.M365_AUX_RULES_FILE || join(configDir(), "aux-rules.json");
}

/** Compile one raw rule object, or return a reason it was dropped. `name` is the
 *  display name, `defaultFullContext` the entry's fullContext default. */
function compileRule(raw: unknown, name: string, defaultFullContext: boolean): { rule: CompiledRule } | { drop: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { drop: "rule is not an object" };
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_KEYS[key]) return { drop: `unknown key "${key}"` };
  }
  const rule: CompiledRule = { name, in: "last-user", fullContext: defaultFullContext, route: true };
  let hasText = false;

  for (const key of TEXT_KEYS) {
    if (obj[key] === undefined) continue;
    if (key === "regex") {
      if (typeof obj.regex !== "string") return { drop: "regex must be a string" };
      const flags = typeof obj.flags === "string" ? obj.flags.replace(/[gy]/g, "") : "";
      try {
        rule.regex = new RegExp(obj.regex, flags);
      } catch (err) {
        return { drop: `invalid regex: ${(err as Error).message}` };
      }
      hasText = true;
      continue;
    }
    if (typeof obj[key] !== "string") return { drop: `${key} must be a string` };
    rule[key] = obj[key] as string;
    hasText = true;
  }

  if (obj.sideTurn !== undefined) {
    if (typeof obj.sideTurn !== "string" || !obj.sideTurn) return { drop: `"sideTurn" must be a non-empty string` };
    rule.sideTurn = obj.sideTurn;
  }
  if (!hasText && rule.sideTurn === undefined) return { drop: "no condition (contains / notContains / startsWith / endsWith / regex / sideTurn)" };

  if (obj.in !== undefined) {
    if (typeof obj.in !== "string" || !SCOPES.includes(obj.in as AuxScope)) return { drop: `invalid "in": ${JSON.stringify(obj.in)}` };
    rule.in = obj.in as AuxScope;
  }
  if (obj.tools !== undefined) {
    if (typeof obj.tools !== "boolean") return { drop: `"tools" must be a boolean` };
    rule.tools = obj.tools;
  }
  if (obj.name !== undefined && typeof obj.name !== "string") return { drop: `"name" must be a string` };
  if (obj.fullContext !== undefined) {
    if (typeof obj.fullContext !== "boolean") return { drop: `"fullContext" must be a boolean` };
    rule.fullContext = obj.fullContext;
  }
  if (obj.route !== undefined) {
    if (typeof obj.route !== "boolean") return { drop: `"route" must be a boolean` };
    rule.route = obj.route;
  }
  if (obj.note !== undefined && typeof obj.note !== "string") return { drop: `"note" must be a string` };
  return { rule };
}

/** Whether a raw rule object is turned off (`enabled: false`); such rules are
 *  skipped at load and never match. */
function ruleEnabled(raw: unknown): boolean {
  return !(typeof raw === "object" && raw !== null && (raw as Record<string, unknown>).enabled === false);
}

/** Parse the file text into rule sets. Pure: collects warnings instead of
 *  logging, so a caller can log them once per load. */
export function parseAuxRules(text: string): { sets: AuxRuleSet[]; warnings: string[] } {
  const warnings: string[] = [];
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { sets: [], warnings: ["aux-rules: top level must be an object of { label: { enabled?, fullContext?, rules } }"] };
  }
  const sets: AuxRuleSet[] = [];
  for (const [label, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      warnings.push(`aux-rules: entry "${label}" is not an object, skipped`);
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    if (entry.enabled === false) continue;
    const defaultFullContext = entry.fullContext === true;
    const rawRules = Array.isArray(entry.rules) ? entry.rules : [];
    const rules: CompiledRule[] = [];
    rawRules.forEach((raw, i) => {
      if (!ruleEnabled(raw)) return; // off in the file: never matches
      const rawName = typeof (raw as Record<string, unknown>)?.name === "string" ? (raw as Record<string, string>).name : undefined;
      const name = rawName ? `${label}/${rawName}` : `${label}/${i}`;
      const res = compileRule(raw, name, defaultFullContext);
      if ("drop" in res) warnings.push(`aux-rules: entry "${label}" dropped rule ${name} (${res.drop})`);
      else rules.push(res.rule);
    });
    if (rules.length === 0) {
      if (rawRules.some(ruleEnabled)) warnings.push(`aux-rules: entry "${label}" has no valid rules, skipped`);
      continue;
    }
    sets.push({ label, rules });
  }
  return { sets, warnings };
}

/** Cache keyed by path: the last good sets and the mtime they were read at. A
 *  bad-JSON read updates the mtime (so it warns once) but keeps the good sets. */
const cache = new Map<string, { mtimeMs: number; sets: AuxRuleSet[] }>();

/** Load the rule sets, reloading only when the file's mtime changes. Missing
 *  file ⇒ no rules (feature dormant). Unparseable JSON ⇒ keep the last good set
 *  for that path and warn once per mtime. */
export function loadAuxRules(path: string = auxRulesFile()): AuxRuleSet[] {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    cache.delete(path);
    return [];
  }
  const cached = cache.get(path);
  if (cached && cached.mtimeMs === mtimeMs) return cached.sets;

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    cache.delete(path);
    return [];
  }
  try {
    const { sets, warnings } = parseAuxRules(text);
    for (const w of warnings) log.info(w);
    cache.set(path, { mtimeMs, sets });
    log.info(`Loaded ${sets.length} aux rule set(s) from ${path}`);
    return sets;
  } catch (err) {
    // Keep the last good set so a mid-edit truncated file doesn't disable the
    // feature; bump the cached mtime so we warn only once per bad version.
    log.info(`aux-rules: ${path} is not valid JSON (${(err as Error).message}); keeping the last good rules`);
    const keep = cached?.sets ?? [];
    cache.set(path, { mtimeMs, sets: keep });
    return keep;
  }
}

/** For tests: drop the per-path cache. */
export function resetAuxRulesCache(): void {
  cache.clear();
}

/** The trailing run of `user` messages (each an independent candidate). */
function trailingUserMessages(messages: Message[]): Message[] {
  const run: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") break;
    run.push(messages[i]);
  }
  return run;
}

/** The candidate message texts a rule's `in` scope selects, trimmed. */
function candidateTexts(rule: CompiledRule, messages: Message[]): string[] {
  let msgs: Message[];
  if (rule.in === "system") msgs = messages.filter((m) => m.role === "system");
  else if (rule.in === "last") msgs = messages.length ? [messages[messages.length - 1]] : [];
  else msgs = trailingUserMessages(messages);
  return msgs.map((m) => getMessageContent(m).trim());
}

/** Whether a single message's text satisfies every text condition of `rule`. */
function textMatches(rule: CompiledRule, text: string): boolean {
  if (rule.contains !== undefined && !text.includes(rule.contains)) return false;
  if (rule.notContains !== undefined && text.includes(rule.notContains)) return false;
  if (rule.startsWith !== undefined && !text.startsWith(rule.startsWith)) return false;
  if (rule.endsWith !== undefined && !text.endsWith(rule.endsWith)) return false;
  if (rule.regex !== undefined && !rule.regex.test(text)) return false;
  return true;
}

/** Whether a request is a side turn carrying `marker` by its message structure:
 *  a system message (developer is normalised to system) containing it, or the
 *  last two messages both `user` with the second-last, trimmed, one whole
 *  `<system-reminder>…</system-reminder>` block containing it. omp sends every
 *  runEphemeralTurn side turn the second way (19.8.11, all compat settings). */
export function sideTurnShape(messages: Message[], marker: string): boolean {
  if (messages.some((m) => m.role === "system" && getMessageContent(m).includes(marker))) return true;
  const n = messages.length;
  if (n < 2 || messages[n - 1].role !== "user" || messages[n - 2].role !== "user") return false;
  const reminder = getMessageContent(messages[n - 2]).trim();
  return reminder.startsWith("<system-reminder>") && reminder.endsWith("</system-reminder>") && reminder.includes(marker);
}

function hasTextCondition(rule: CompiledRule): boolean {
  return TEXT_KEYS.some((k) => rule[k] !== undefined);
}

function ruleMatches(rule: CompiledRule, req: AuxMatchRequest): boolean {
  if (rule.tools !== undefined) {
    const hasTools = Array.isArray(req.tools) && req.tools.length > 0;
    if (rule.tools !== hasTools) return false;
  }
  if (rule.sideTurn !== undefined && !sideTurnShape(req.messages, rule.sideTurn)) return false;
  if (!hasTextCondition(rule)) return true;
  return candidateTexts(rule, req.messages).some((text) => textMatches(rule, text));
}

/** The first rule across every set that matches `req`, or null. A matching
 *  `route: false` rule also yields null: the request stays on its main thread.
 *  `sets` defaults to the loaded file. */
export function matchAuxRequest(req: AuxMatchRequest, sets: AuxRuleSet[] = loadAuxRules()): AuxMatch | null {
  for (const set of sets) {
    const rule = set.rules.find((r) => ruleMatches(r, req));
    if (rule) return rule.route ? { label: set.label, rule: rule.name, fullContext: rule.fullContext } : null;
  }
  return null;
}
