/**
 * Per-model native MCP settings, from a user-visible config file.
 *
 * The file is a pair of **per-transport overlays** — `streamhub` and `chathub` —
 * each a map of base model id → the fields that differ from the code default:
 * `streamHubVariants`, `continuationHint`, `turnCallLimit` and
 * `firstTurnCallLimit`. The shipped defaults live in the
 * tracked `config/native-models.json`; an optional user file
 * (`M365_NATIVE_MODELS_FILE`, else `~/.config/opencode-m365/native-models.json`)
 * is deep-merged per transport/model over them.
 *
 * Only these four fields live here. A native turn's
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
  /** Tool calls a native turn runs before the proxy rolls it over to a fresh
   *  turn on the same thread, one under M365's cut-off for this model and
   *  transport (0 = never roll over). */
  turnCallLimit: number;
  /** The same for a conversation's first native turn; defaults to the row's
   *  `turnCallLimit` when unset. */
  firstTurnCallLimit: number;
  /** How a first turn with a lower limit is handled: `prime` opens the M365
   *  conversation with a short tool-free turn so the request runs under
   *  `turnCallLimit` (costs one turn; for models with no turn budget), and
   *  `rollover` keeps the request first and rolls it over at
   *  `firstTurnCallLimit` (no extra turn). */
  firstTurnStrategy: NativeFirstTurnStrategy;
  /** The prompt says when the proxy hands a long run of tool calls to a fresh
   *  turn, and both sides of the handover call carry a marker. */
  handoverNote: boolean;
}

export type NativeFirstTurnStrategy = "prime" | "rollover";

/** M365 serves 100 tool calls in one turn by default; roll over at the 99th. */
export const DEFAULT_TURN_CALL_LIMIT = 99;

/** The code default for a model with no overlay row. */
const CODE_DEFAULT: NativeSettings = {
  streamHubVariants: [],
  continuationHint: false,
  turnCallLimit: DEFAULT_TURN_CALL_LIMIT,
  firstTurnCallLimit: DEFAULT_TURN_CALL_LIMIT,
  firstTurnStrategy: "rollover",
  handoverNote: true,
};

const CallLimitSchema = z.number().int().min(0);

// A per-model overlay row: every field optional. `strict` so a typo'd field
// name is a clear error rather than a silent no-op.
const OverlayRowSchema = z.strictObject({
  streamHubVariants: z.array(z.string()).optional(),
  continuationHint: z.boolean().optional(),
  turnCallLimit: CallLimitSchema.optional(),
  firstTurnCallLimit: CallLimitSchema.optional(),
  firstTurnStrategy: z.enum(["prime", "rollover"]).optional(),
  handoverNote: z.boolean().optional(),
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
    // GPT-6 Sol: 20 calls on the first StreamHub turn, 100 on the next (Dec 25).
    // It runs on the included scenario (no paid turn budget), so it is primed.
    "gpt-6-sol": { streamHubVariants: ["feature.enableFluxV4"], firstTurnCallLimit: 19, firstTurnStrategy: "prime" },
    "gpt-6.1-sol": { streamHubVariants: ["feature.enableFluxV4"] },
    "gpt-6.2-sol": { streamHubVariants: ["feature.enableFluxV4"] },
    "claude-opus-4.8": { continuationHint: true },
    "claude-opus-5.5": { continuationHint: true },
    // claude-auto and Sonnet 5.5 stopped at 20 calls on a conversation's first
    // StreamHub turn and ran 80–230 on the next (Dec 24). Opus 5.5's 20 there was
    // the model pausing, and GPT-6.1 Sol hit the usual 100.
    // claude-auto spends no turn budget, so it gets the priming turn; Sonnet
    // 5.5 is budgeted, so it rolls its first turn over at 19 instead.
    "claude-auto": { continuationHint: true, firstTurnCallLimit: 19, firstTurnStrategy: "prime" },
    "claude-sonnet-5.5": { firstTurnCallLimit: 19 },
  },
  // Chathub cut these models off at 20 tool calls on every turn (Dec 24, 4 of 4
  // runs each; later calls came back empty). GPT-6.2 Sol reached 99–100.
  chathub: {
    // GPT-6 Sol: 15 (model stopped), 20, 20, 20 with the read tool reported as
    // no longer returning content after each 20 (Dec 25).
    "gpt-6-sol": { turnCallLimit: 19 },
    "claude-opus-5.5": { turnCallLimit: 19 },
    "claude-sonnet-5.5": { turnCallLimit: 19 },
    "gpt-6.1-sol": { turnCallLimit: 19 },
    "gpt-6-think-deeper": { turnCallLimit: 19 },
  },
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
    const turnCallLimit = row.turnCallLimit ?? CODE_DEFAULT.turnCallLimit;
    out.set(key, {
      streamHubVariants: row.streamHubVariants ?? CODE_DEFAULT.streamHubVariants,
      continuationHint: row.continuationHint ?? CODE_DEFAULT.continuationHint,
      turnCallLimit,
      firstTurnCallLimit: row.firstTurnCallLimit ?? turnCallLimit,
      firstTurnStrategy: row.firstTurnStrategy ?? CODE_DEFAULT.firstTurnStrategy,
      handoverNote: row.handoverNote ?? CODE_DEFAULT.handoverNote,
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
