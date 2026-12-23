/**
 * A request's tool profile: which tools a harness sends, as a short hash.
 *
 * M365 caches a native agent's tool list for 3–5 minutes after its last use, so
 * two harnesses with different tool lists on one account's agent inside that
 * window see each other's tools. The proxy routes native tool requests so that
 * an account serves one tool profile at a time (proxy-lib tool-bindings.ts).
 *
 * The hash covers each tool's name and input schema, in name order. Tool
 * descriptions are left out, so a harness that rewords a description keeps its
 * profile; a schema is hashed whole (with its key order normalised), since a
 * parameter can itself be called `description`.
 */

import { createHash } from "node:crypto";

/** A tool definition in any of the shapes clients send: OpenAI Chat
 *  (`function.name` / `function.parameters`), Responses (`name` / `parameters`)
 *  or Anthropic Messages (`name` / `input_schema`). */
export interface ToolProfileInput {
  name?: string;
  parameters?: unknown;
  input_schema?: unknown;
  function?: { name?: string; parameters?: unknown };
}

/** `tp_<8 hex>` for a tool list; null for an empty list or one with no named tool. */
export function toolProfileOf(tools: readonly ToolProfileInput[] | undefined | null): string | null {
  if (!tools || tools.length === 0) return null;
  const entries: Array<[string, unknown]> = [];
  for (const t of tools) {
    const name = t.function?.name ?? t.name;
    if (typeof name !== "string" || !name) continue;
    entries.push([name, t.function ? t.function.parameters ?? null : t.parameters ?? t.input_schema ?? null]);
  }
  if (entries.length === 0) return null;
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash("sha256").update(canonicalJson(entries)).digest("hex");
  return `tp_${digest.slice(0, 8)}`;
}

/** JSON with every object's keys sorted, so key order doesn't change the hash. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
