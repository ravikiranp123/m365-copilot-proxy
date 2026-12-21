/**
 * Per-model native MCP settings: the StreamHub `variants` a model needs for its
 * tools to survive, and whether a follow-up turn gets a continuation hint.
 *
 * The table is the source of truth; `M365_STREAMHUB_MODEL_VARIANTS` (inline
 * JSON, model id → variant list) only overrides a row's variants, so an
 * operator can retune a model without a code change. Evidence for the rows lives
 * in docs/hypotheses.md F71.24/F71.25 and the live step-9 checks.
 */

import { warnOnStderr, type EnvLike } from "./env-flags.js";

export interface NativeModelSettings {
  /** Extra StreamHub `variants` appended for this model on the native path. */
  streamHubVariants: string[];
  /** Whether a turn ≥1 gets a "tools can be called directly" hint. */
  continuationHint: boolean;
}

// Keyed by base model id (route and runtime suffixes stripped). A model absent
// here gets nothing: no variants and no hint.
const TABLE: Record<string, NativeModelSettings> = {
  "gpt-6-sol": { streamHubVariants: ["feature.enableFluxV4"], continuationHint: false },
  "gpt-6.1-sol": { streamHubVariants: ["feature.enableFluxV4"], continuationHint: false },
  "gpt-6.2-sol": { streamHubVariants: ["feature.enableFluxV4"], continuationHint: false },
  "claude-opus-4.8": { streamHubVariants: [], continuationHint: true },
  "claude-opus-5.5": { streamHubVariants: [], continuationHint: true },
};

/**
 * The base model id a settings row is keyed by: lower-cased, with the `(route)…`
 * suffix and the `-substrate` runtime suffix removed (`gpt-6.2-sol-substrate` →
 * `gpt-6.2-sol`).
 */
export function baseNativeModelId(model: string): string {
  let base = model.trim().toLowerCase();
  const paren = base.indexOf("(");
  if (paren >= 0) base = base.slice(0, paren);
  return base.replace(/-substrate$/, "");
}

type Override = Map<string, string[]>;

// Parsed once per distinct raw value, so a bad value warns a single time.
const parsedOverrides = new Map<string, Override | null>();

function parseOverride(raw: string | undefined, warn: (message: string) => void): Override {
  if (raw === undefined || raw.trim() === "") return new Map();
  if (parsedOverrides.has(raw)) return parsedOverrides.get(raw) ?? new Map();

  const fail = (why: string): Override => {
    warn(`M365_STREAMHUB_MODEL_VARIANTS is ${why}; ignoring it`);
    parsedOverrides.set(raw, null);
    return new Map();
  };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail("not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail("not a JSON object of model → variant list");
  }
  const map: Override = new Map();
  for (const [model, variants] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(variants) || !variants.every((v) => typeof v === "string")) {
      return fail(`not a string array for ${JSON.stringify(model)}`);
    }
    map.set(baseNativeModelId(model), variants as string[]);
  }
  parsedOverrides.set(raw, map);
  return map;
}

/**
 * The native settings for a model: the table row (default none), with its
 * variants replaced when `M365_STREAMHUB_MODEL_VARIANTS` names the model.
 */
export function nativeModelSettings(
  model: string,
  env: EnvLike = process.env,
  warn: (message: string) => void = warnOnStderr,
): NativeModelSettings {
  const base = baseNativeModelId(model);
  const row = TABLE[base];
  const overrides = parseOverride(env.M365_STREAMHUB_MODEL_VARIANTS, warn);
  const streamHubVariants = overrides.has(base) ? overrides.get(base)! : (row?.streamHubVariants ?? []);
  return { streamHubVariants, continuationHint: row?.continuationHint ?? false };
}

/** Test seam: forget parsed overrides so a changed env value is read again. */
export function resetNativeModelSettings(): void {
  parsedOverrides.clear();
}
