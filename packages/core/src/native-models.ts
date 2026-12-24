/**
 * Per-model native MCP settings, from a user-visible config file.
 *
 * The file is a pair of **per-transport overlays** — `streamhub` and `chathub` —
 * each a map of base model id → the fields that differ from the code default:
 * `streamHubVariants` and `continuationHint`. The shipped defaults live in the
 * tracked `config/native-models.json`; an optional user file
 * (`M365_NATIVE_MODELS_FILE`, else `~/.config/opencode-m365/native-models.json`)
 * is deep-merged per transport/model over them.
 *
 * Only `streamHubVariants` and `continuationHint` live here. A native turn's
 * **transport** comes from `getTransportForModel(model)` (`STREAMHUB_MODELS`
 * on StreamHub, else `M365_TRANSPORT`), and its **scenario/licenseType** from
 * the upstream per-model routing (`getScenarioForModel`, which honours
 * `M365_SCENARIO` / `M365_LICENSE_TYPE`) — the config never carries routing.
 *
 * Precedence per field: code default < shipped overlay[transport] < user overlay
 * [transport]. Only the native MCP path reads this; agent-less routing is
 * unchanged. The file is validated with zod at load, and an invalid file fails
 * closed with one clear error naming the file and the offending field.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import type { EnvLike } from "./env-flags.js";

export type NativeTransport = "chathub" | "streamhub";

/** The resolved native settings for a model on one transport. */
export interface NativeSettings {
  streamHubVariants: string[];
  continuationHint: boolean;
}

/** The code default for a model with no overlay row. */
const CODE_DEFAULT: NativeSettings = { streamHubVariants: [], continuationHint: false };

// A per-model overlay row: only the two fields, both optional. `strict` so a
// typo'd field name is a clear error rather than a silent no-op.
const OverlayRowSchema = z.strictObject({
  streamHubVariants: z.array(z.string()).optional(),
  continuationHint: z.boolean().optional(),
});

const OverlaySchema = z.record(z.string(), OverlayRowSchema);

// `$schema` is allowed (editor hint); the two transport overlays are optional.
const FileSchema = z.object({
  $schema: z.string().optional(),
  streamhub: OverlaySchema.optional(),
  chathub: OverlaySchema.optional(),
});
type ConfigFile = z.infer<typeof FileSchema>;

/**
 * The shipped defaults, embedded so they load from any cwd and from the bundled
 * proxy (whose Nitro bundle stubs `import.meta.url` to `file:///_entry.js`, so a
 * module-relative file walk can't find `config/native-models.json`). The tracked
 * `config/native-models.json` is the user-facing copy; a test asserts the two are
 * identical so they can't drift.
 */
export const SHIPPED_NATIVE_MODELS: ConfigFile = {
  streamhub: {
    "gpt-6-sol": { streamHubVariants: ["feature.enableFluxV4"] },
    "gpt-6.1-sol": { streamHubVariants: ["feature.enableFluxV4"] },
    "gpt-6.2-sol": { streamHubVariants: ["feature.enableFluxV4"] },
    "claude-opus-4.8": { continuationHint: true },
    "claude-opus-5.5": { continuationHint: true },
    "claude-auto": { continuationHint: true },
  },
  chathub: {},
};

/** The two transports, loaded: for each, model base id → resolved settings. */
export interface LoadedNativeModels {
  streamhub: Map<string, NativeSettings>;
  chathub: Map<string, NativeSettings>;
}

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

/** The tracked shipped-defaults path. Found by walking up from THIS MODULE's dir
 *  (never the cwd, so the proxy started from any directory holding a stray
 *  `config/native-models.json` can't load it, F22) for `config/native-models.json`,
 *  stopping at the filesystem root. Resolves from `src` (tests), the per-package
 *  `dist`, and the bundled proxy `.output` alike. */
export function shippedNativeModelsPath(): string {
  const rel = join("config", "native-models.json");
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; ) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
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

function parseFile(path: string): ConfigFile {
  return parseConfig(readJson(path), path);
}

/** Validate an already-parsed config object (a file's JSON, or the embedded
 *  shipped defaults), naming `source` in any error. */
function parseConfig(value: unknown, source: string): ConfigFile {
  const parsed = FileSchema.safeParse(value);
  if (!parsed.success) throw new Error(`native model config: ${source} is invalid at ${firstIssue(parsed.error)}`);
  return parsed.data;
}

export interface LoadNativeModelsOptions {
  env?: EnvLike;
  /** Shipped-defaults path; defaults to the tracked config/native-models.json. */
  defaultsPath?: string;
  /** User-override path; defaults to M365_NATIVE_MODELS_FILE or ~/.config/opencode-m365/native-models.json. */
  overridePath?: string;
}

function mergeOverlay(shipped: z.infer<typeof OverlaySchema> = {}, user: z.infer<typeof OverlaySchema> = {}): Map<string, NativeSettings> {
  // Key every row by its base model id (lower-cased, suffix-stripped) so a user
  // row written as "GPT-6-Sol" or "gpt-6-sol-substrate" merges over the shipped
  // "gpt-6-sol" and is found by the same lookup, instead of being silently
  // ignored (F21). On a collision the later (user) write wins per field.
  const rows = new Map<string, z.infer<typeof OverlayRowSchema>>();
  for (const overlay of [shipped, user]) {
    for (const [model, row] of Object.entries(overlay)) {
      const key = baseNativeModelId(model);
      rows.set(key, { ...rows.get(key), ...row });
    }
  }
  const out = new Map<string, NativeSettings>();
  for (const [key, row] of rows) {
    out.set(key, {
      streamHubVariants: row.streamHubVariants ?? CODE_DEFAULT.streamHubVariants,
      continuationHint: row.continuationHint ?? CODE_DEFAULT.continuationHint,
    });
  }
  return out;
}

/**
 * Load the shipped file and the user file (if present) and merge each
 * transport's overlay field-by-field, shipped then user. Fails closed: an
 * unreadable/invalid file throws naming the file and field.
 */
export function loadNativeModels(options: LoadNativeModelsOptions = {}): LoadedNativeModels {
  const env = options.env ?? process.env;
  // The shipped defaults are embedded (SHIPPED_NATIVE_MODELS), so they load from
  // any cwd / the bundled proxy. A test's `defaultsPath` reads a file instead.
  const shipped = options.defaultsPath !== undefined ? parseFile(options.defaultsPath) : parseConfig(SHIPPED_NATIVE_MODELS, "shipped defaults");
  const overridePath = options.overridePath ?? userOverridePath(env);
  const user: ConfigFile = existsSync(overridePath) ? parseFile(overridePath) : {};
  return {
    streamhub: mergeOverlay(shipped.streamhub, user.streamhub),
    chathub: mergeOverlay(shipped.chathub, user.chathub),
  };
}

let cache: LoadedNativeModels | undefined;

function loaded(options?: LoadNativeModelsOptions): LoadedNativeModels {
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
 * The resolved native settings for a model on a transport: the code default,
 * with the shipped and then user overlay for that transport applied. A model
 * with no overlay row gets the code default (no variants, no hint).
 */
export function nativeSettings(model: string, transport: NativeTransport, options?: LoadNativeModelsOptions): NativeSettings {
  return loaded(options)[transport].get(baseNativeModelId(model)) ?? CODE_DEFAULT;
}
