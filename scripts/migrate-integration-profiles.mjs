#!/usr/bin/env node
// Migrate the multi-process integration's config/profiles.json to the in-process
// profiles layer this build uses (M365_PROFILES=1): a flat profiles.json
// ({ default, profiles: { <name>: { enabled, nativeMcpAgentId } } }) and a
// prod.env the single proxy reads. The integration ran one worker per profile,
// each on its own port, routed by a front gateway on 4141; this build serves
// every enabled profile in one process on one port, keyed by the model-ID prefix.
//
// Integration knobs with no counterpart here (modelPolicy allow flags and route
// table, observe, gateway/ports) are reported, not written: the routing they
// described is reproduced by config/native-models.json plus M365_TRANSPORT. Run
// with --help for usage. Pure helpers are exported for the unit test.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_FROM = "/Users/ravi/projects/proxies/m365-copilot-proxy/config/profiles.json";
export const DEFAULT_OUT_DIR = join(homedir(), ".config", "opencode-m365");

/** The native agent id a profile resolves: its own env wins, else the shared
 *  defaults.env when the profile inherits defaults (inheritDefaults !== false). */
export function resolveAgentId(name, integration) {
  const profile = integration.profiles?.[name] ?? {};
  const own = profile.env?.M365_NATIVE_MCP_AGENT_ID?.trim();
  if (own) return own;
  if (profile.inheritDefaults === false) return undefined;
  return integration.defaults?.env?.M365_NATIVE_MCP_AGENT_ID?.trim() || undefined;
}

/**
 * Classify every integration profile as enabled or skipped, with a reason.
 * Enabled = a deliberately-provisioned identity that resolves a native agent id:
 * it declares its own dataDir (not a bare `{ port }` probe placeholder) and is
 * not opted out of the shared defaults in a way that leaves it with no agent id.
 * The integration has no explicit `enabled` flag, so this is the usable-account
 * rule; the full classification is printed so a human can veto before cutover.
 */
export function classifyProfiles(integration) {
  const out = [];
  for (const [name, profile] of Object.entries(integration.profiles ?? {})) {
    const agentId = resolveAgentId(name, integration);
    const hasDataDir = typeof profile.dataDir === "string" && profile.dataDir.length > 0;
    let enabled = true;
    let reason = "provisioned identity with a native agent id";
    if (!agentId) {
      enabled = false;
      reason = profile.inheritDefaults === false
        ? "opts out of defaults and declares no own agent id"
        : "no native agent id resolved";
    } else if (!hasDataDir) {
      enabled = false;
      reason = "bare port-only probe placeholder (no dataDir)";
    }
    out.push({ name, enabled, agentId, reason });
  }
  return out;
}

/** The flat profiles.json this build reads, from the integration config. */
export function buildProfilesConfig(integration) {
  const profiles = {};
  for (const { name, enabled, agentId } of classifyProfiles(integration)) {
    if (!enabled) continue;
    profiles[name] = { enabled: true, ...(agentId ? { nativeMcpAgentId: agentId } : {}) };
  }
  const def = typeof integration.defaultProfile === "string" ? integration.defaultProfile : "default";
  return { default: def, profiles };
}

/** The env this build's single proxy reads, derived from the integration config.
 *  Fixed switchover settings, plus the shared native agent id. Integration env
 *  keys this build does not read (M365_STREAMHUB_MODEL_VARIANTS, M365_DIRECT_TOOL_HINT)
 *  are intentionally dropped — see notCarriedTable. */
export function buildProdEnv(integration) {
  const sharedAgent = integration.defaults?.env?.M365_NATIVE_MCP_AGENT_ID?.trim();
  const env = {
    M365_PROFILES: "1",
    ...(sharedAgent ? { M365_NATIVE_MCP_AGENT_ID: sharedAgent } : {}),
    M365_NATIVE_MCP_READONLY_HINT: "1",
    M365_TRANSPORT: "streamhub",
    M365_PAID_TURN_PROMPT: "1",
    M365_PAID_ASK_DIRECTIVE: "0",
  };
  return env;
}

/** The env keys this build reads, so any OTHER integration defaults.env key is
 *  reported as carried (if read) or dropped (if not). */
const ENV_KEYS_WE_READ = new Set([
  "M365_NATIVE_MCP_AGENT_ID",
  "M365_NATIVE_MCP_READONLY_HINT",
  "M365_TRANSPORT",
  "M365_PAID_TURN_PROMPT",
  "M365_PAID_ASK_DIRECTIVE",
]);

/** Serialize an env map to a dotenv file body (stable key order). */
export function formatEnvFile(env) {
  return Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
}

/** The integration settings with no direct counterpart here, each with whether
 *  this build already gives the same behaviour (and how). Returned as rows so the
 *  CLI prints a table and the test asserts on it. */
export function notCarriedTable(integration) {
  const policy = integration.defaults?.modelPolicy ?? {};
  const rows = [];
  rows.push({
    setting: "modelPolicy.allowMetered",
    value: String(policy.allowMetered ?? "(unset)"),
    sameBehaviour: policy.allowMetered !== false,
    note: "this build serves metered models by default (no allow gate); allowMetered:true matches",
  });
  rows.push({
    setting: "modelPolicy.allowCredits",
    value: String(policy.allowCredits ?? "(unset)"),
    sameBehaviour: policy.allowCredits !== true,
    note: "this build does not route credit backends on the native path by default; allowCredits:false matches",
  });
  rows.push({
    setting: "modelPolicy.routes/rules",
    value: `${Object.keys(policy.routes ?? {}).length} route(s)`,
    sameBehaviour: true,
    note: "per-route transport+scenario is reproduced by M365_TRANSPORT=streamhub plus the native agent id: nativeTurnRouting routes every turn (agent-attached AND agent-less) by getScenarioForModel when M365_NATIVE_MCP_AGENT_ID is set (prod.env sets it), so an included model (Opus 4.8) stays on OfficeWebIncludedCopilot and a paid one (Opus 5.5) on OfficeWebPaidCopilot — NOT StreamHub's default `officeweb`, which would meter Opus 4.8",
  });
  const variants = integration.defaults?.env?.M365_STREAMHUB_MODEL_VARIANTS;
  rows.push({
    setting: "env.M365_STREAMHUB_MODEL_VARIANTS",
    value: variants ? "(set)" : "(unset)",
    sameBehaviour: true,
    note: "not read by this build; the same flux-v4 variants live in config/native-models.json",
  });
  const directHint = integration.defaults?.env?.M365_DIRECT_TOOL_HINT;
  rows.push({
    setting: "env.M365_DIRECT_TOOL_HINT",
    value: directHint ?? "(unset)",
    sameBehaviour: true,
    note: "not read by this build; the native path uses the server-side tool catalog, no direct-call hint",
  });
  rows.push({
    setting: "defaults.observe.accessLog",
    value: String(integration.defaults?.observe?.accessLog ?? "(unset)"),
    sameBehaviour: true,
    note: "observability only, not routing; this build has its own access logging and does not read this key",
  });
  rows.push({
    setting: "routing.port / per-profile port",
    value: String(integration.routing?.port ?? "(unset)"),
    sameBehaviour: true,
    note: "not applicable: one in-process proxy on one port, profiles keyed by model-ID prefix instead of a port each",
  });
  // Any further defaults.env key this build does read but the fixed set above omits.
  for (const [k, v] of Object.entries(integration.defaults?.env ?? {})) {
    if (k === "M365_NATIVE_MCP_AGENT_ID" || k === "M365_STREAMHUB_MODEL_VARIANTS" || k === "M365_DIRECT_TOOL_HINT") continue;
    rows.push({
      setting: `env.${k}`,
      value: String(v),
      sameBehaviour: ENV_KEYS_WE_READ.has(k),
      note: ENV_KEYS_WE_READ.has(k) ? "read by this build; carried into prod.env" : "not read by this build; dropped",
    });
  }
  return rows;
}

function formatTable(rows) {
  const head = ["setting", "integration value", "same?", "how this build gives the same behaviour"];
  const body = rows.map((r) => [r.setting, r.value, r.sameBehaviour ? "yes" : "NO", r.note]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)));
  const line = (cols) => cols.map((c, i) => c.padEnd(widths[i])).join("  ");
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

function parseArgs(argv) {
  const args = { from: DEFAULT_FROM, outDir: DEFAULT_OUT_DIR, force: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--force") args.force = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--from") args.from = argv[++i];
    else if (a === "--out-dir") args.outDir = argv[++i];
    else if (a.startsWith("--from=")) args.from = a.slice("--from=".length);
    else if (a.startsWith("--out-dir=")) args.outDir = a.slice("--out-dir=".length);
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

const USAGE = `Usage: node scripts/migrate-integration-profiles.mjs [options]

  --from <path>      integration config/profiles.json (default: ${DEFAULT_FROM})
  --out-dir <dir>    where to write profiles.json and prod.env (default: ${DEFAULT_OUT_DIR})
  --force            overwrite existing profiles.json / prod.env
  --dry-run          print the result and the not-carried-over table, write nothing
  --help             this message
`;

export function migrate(argv = process.argv.slice(2), { log = console.log, errorLog = console.error } = {}) {
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }

  if (!existsSync(args.from)) { errorLog(`integration config not found: ${args.from}`); return 1; }
  let integration;
  try {
    integration = JSON.parse(readFileSync(args.from, "utf-8"));
  } catch (err) {
    errorLog(`could not parse ${args.from}: ${err.message}`);
    return 1;
  }

  const profilesConfig = buildProfilesConfig(integration);
  const prodEnv = buildProdEnv(integration);
  const classes = classifyProfiles(integration);
  const table = notCarriedTable(integration);

  log(`From: ${args.from}`);
  log(`Default profile: ${profilesConfig.default}`);
  log("");
  log("Profiles:");
  for (const c of classes) {
    log(`  ${c.enabled ? "[enabled] " : "[skipped] "}${c.name}${c.agentId ? ` (agent ${c.agentId})` : ""} — ${c.reason}`);
  }
  log("");
  log("Settings NOT carried over (reproduced elsewhere or not applicable):");
  log(formatTable(table));
  log("");

  const profilesPath = join(args.outDir, "profiles.json");
  const envPath = join(args.outDir, "prod.env");

  if (args.dryRun) {
    log(`--- ${profilesPath} (dry run) ---`);
    log(JSON.stringify(profilesConfig, null, 2));
    log(`--- ${envPath} (dry run) ---`);
    log(formatEnvFile(prodEnv));
    return 0;
  }

  for (const p of [profilesPath, envPath]) {
    if (existsSync(p) && !args.force) {
      errorLog(`refusing to overwrite ${p} (use --force)`);
      return 1;
    }
  }
  mkdirSync(dirname(profilesPath), { recursive: true });
  writeFileSync(profilesPath, JSON.stringify(profilesConfig, null, 2) + "\n");
  writeFileSync(envPath, formatEnvFile(prodEnv));
  log(`Wrote ${profilesPath}`);
  log(`Wrote ${envPath}`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(migrate());
}
