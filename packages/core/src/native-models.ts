/**
 * Per-model native MCP settings, from a user-visible config file.
 *
 * Shipped defaults live in the tracked `config/native-models.json`; an optional
 * `~/.config/opencode-m365/native-models.json` (or `M365_NATIVE_MODELS_FILE`) is
 * merged over them (see loadNativeModels). Each row carries the native turn's routing —
 * `transport` (chathub/streamhub), `scenario`, `licenseType` — and its
 * `streamHubVariants` and `continuationHint`.
 *
 * Only the native MCP path reads this (session.ts, when the declarative agent is
 * attached); agent-less routing is unchanged. The file is validated with zod at
 * load, and an invalid file fails closed with one clear error naming the file
 * and the offending field.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import type { EnvLike } from "./env-flags.js";

export type NativeTransport = "chathub" | "streamhub";

export interface NativeModelRow {
  transport: NativeTransport;
  scenario: string;
  licenseType: string;
  streamHubVariants: string[];
  continuationHint: boolean;
}

const RowSchema = z.object({
  transport: z.enum(["chathub", "streamhub"]),
  scenario: z.string().min(1),
  licenseType: z.string().min(1),
  streamHubVariants: z.array(z.string()),
  continuationHint: z.boolean(),
});

const PartialRowSchema = RowSchema.partial();

/** Both files share one shape: an optional `defaults` row applied to every
 *  model, and per-model rows holding only the fields that differ. */
const FileSchema = z.object({
  defaults: PartialRowSchema.optional(),
  models: z.record(z.string(), PartialRowSchema).default({}),
});
type ConfigFile = z.infer<typeof FileSchema>;

/**
 * The base model id a row is keyed by: lower-cased, with the `(route)…` suffix
 * and the `-substrate` runtime suffix removed (`gpt-6.2-sol-substrate` →
 * `gpt-6.2-sol`).
 */
export function baseNativeModelId(model: string): string {
  let base = model.trim().toLowerCase();
  const paren = base.indexOf("(");
  if (paren >= 0) base = base.slice(0, paren);
  return base.replace(/-substrate$/, "");
}

/** The tracked shipped-defaults path. Found by walking up from this module (or
 *  the cwd) for `config/native-models.json`, so it resolves from `src` (tests),
 *  the per-package `dist`, and the bundled proxy `.output` alike. */
export function shippedNativeModelsPath(): string {
  const rel = join("config", "native-models.json");
  const starts = [dirname(fileURLToPath(import.meta.url)), process.cwd()];
  for (const start of starts) {
    for (let dir = start; ; ) {
      const candidate = join(dir, rel);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Not found anywhere: return the module-relative guess so the error names a path.
  return fileURLToPath(new URL("../../../config/native-models.json", import.meta.url));
}

function userOverridePath(env: EnvLike): string {
  return env.M365_NATIVE_MODELS_FILE?.trim() || join(homedir(), ".config", "opencode-m365", "native-models.json");
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue?.path.join(".") || "(root)";
  return `${path}: ${issue?.message ?? "invalid"}`;
}

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`native model config: cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`native model config: ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface LoadNativeModelsOptions {
  env?: EnvLike;
  /** Shipped-defaults path; defaults to the tracked config/native-models.json. */
  defaultsPath?: string;
  /** User-override path; defaults to M365_NATIVE_MODELS_FILE or ~/.config/opencode-m365/native-models.json. */
  overridePath?: string;
}

function parseFile(path: string): ConfigFile {
  const parsed = FileSchema.safeParse(readJson(path));
  if (!parsed.success) throw new Error(`native model config: ${path} is invalid at ${firstIssue(parsed.error)}`);
  return parsed.data;
}

/**
 * Load the shipped file and the user file (if present) and merge each model's
 * row, least to most specific: shipped defaults → user defaults → shipped
 * model row → user model row. Fails closed: an unreadable/invalid file, or a
 * merged row that is still incomplete, throws naming the file and field.
 */
export function loadNativeModels(options: LoadNativeModelsOptions = {}): Map<string, NativeModelRow> {
  const env = options.env ?? process.env;
  const shippedPath = options.defaultsPath ?? shippedNativeModelsPath();
  const shipped = parseFile(shippedPath);
  const overridePath = options.overridePath ?? userOverridePath(env);
  const user: ConfigFile = existsSync(overridePath) ? parseFile(overridePath) : { models: {} };

  const merged = new Map<string, NativeModelRow>();
  for (const model of new Set([...Object.keys(shipped.models), ...Object.keys(user.models)])) {
    const full = RowSchema.safeParse({ ...shipped.defaults, ...user.defaults, ...shipped.models[model], ...user.models[model] });
    if (!full.success) {
      const source = model in user.models ? overridePath : shippedPath;
      throw new Error(`native model config: merged row for "${model}" in ${source} is incomplete or invalid at ${firstIssue(full.error)}`);
    }
    merged.set(model, full.data);
  }
  return merged;
}

let cache: Map<string, NativeModelRow> | undefined;

/** The loaded config, cached. First call loads and validates (throws on invalid). */
function models(options?: LoadNativeModelsOptions): Map<string, NativeModelRow> {
  if (options) return loadNativeModels(options);
  if (!cache) cache = loadNativeModels();
  return cache;
}

/** Validate and warm the cache; call at startup so an invalid file fails there. */
export function validateNativeModels(): void {
  cache = loadNativeModels();
}

/** Forget the cached config (test seam, and after a config change). */
export function resetNativeModelsCache(): void {
  cache = undefined;
}

/**
 * The native settings row for a model (looked up by base id), or `undefined`
 * when the model has no row — in which case the native path leaves routing to
 * the normal `getTurnRouting` and adds no variants or hint.
 */
export function nativeModelConfig(model: string, options?: LoadNativeModelsOptions): NativeModelRow | undefined {
  return models(options).get(baseNativeModelId(model));
}
