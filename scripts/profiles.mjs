#!/usr/bin/env node
// Manage in-process profiles (M365_PROFILES=1). Each profile is a directory
// under ~/.config/opencode-m365/profiles/<name>/ (secrets.json, msal-cache.json,
// browser-profile/, agent-id.json) plus an entry in profiles.json.
//
//   pnpm profiles list
//   pnpm profiles add <name> [--email E --password P --mfa SEED] [--secrets FILE]
//                            [--native-agent T_...] [--no-signin]
//   pnpm profiles rm <name> [--purge]
//   pnpm profiles enable <name>
//   pnpm profiles disable <name>
//   pnpm profiles default <name>
//   pnpm profiles usage [all|<name>...]
//   pnpm profiles sync                   write the running proxy's models to pi
//   pnpm profiles start [all|<name>...]   start the proxy (names: enable those profiles)
//   pnpm profiles stop [all|<name>...]    stop the proxy (names: disable those profiles)
//   pnpm profiles restart [all|<name>...]
//   pnpm profiles status
//
// start/stop/status keep proxyctl's `external` lifecycle (proxies.toml runs
// `pnpm profiles start all` / `stop all` / `status` in this checkout) working:
// one in-process proxy on PORT (default 4141), env from <config>/prod.env with
// the caller's env winning, pid in <config>/proxy.pid, stdout in <config>/proxy.out.
//
// `add` writes secrets.json then signs in headlessly, so a bad credential fails
// now rather than on the first request. The running proxy reloads profiles.json
// on change, so enable/disable/default/add/rm take effect without a restart.
//
// Named .mjs (not profiles.ts) to match the repo's other CLIs (harness-install,
// harness-grant), which run as Node ESM and import the built dist.

import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

async function core() {
  return import(join(REPO, "packages", "core", "dist", "index.mjs"));
}
async function proxyLib() {
  return import(join(REPO, "packages", "proxy-lib", "dist", "index.mjs"));
}

/** Resolve the profiles.json path (M365_PROFILES_FILE, else <config>/profiles.json). */
export async function resolveProfilesFile() {
  const { profilesFile } = await proxyLib();
  return profilesFile();
}

function conversationsFile(profilesPath) {
  return join(dirname(profilesPath), "conversations.json");
}

/** Write JSON atomically (tmp file + rename), private, so a running proxy never
 *  reads a half-written conversations.json. */
function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return fallback;
  }
}

// --- Commands (pure-ish; a profilesFile is injected so tests use a temp dir) ---

export async function cmdList({ profilesFile } = {}) {
  const path = profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig } = await proxyLib();
  const config = loadProfilesConfig(path);
  const conv = readJson(conversationsFile(path), {});
  const counts = {};
  for (const name of Object.values(conv)) counts[name] = (counts[name] ?? 0) + 1;
  const names = Object.keys(config.profiles);
  if (names.length === 0) return ["No profiles configured."];
  return names.map((name) => {
    const e = config.profiles[name];
    const flags = [e.enabled ? "enabled" : "disabled"];
    if (name === config.default) flags.push("default");
    if (e.nativeMcpAgentId) flags.push("harness");
    return `${name}  [${flags.join(", ")}]  ${counts[name] ?? 0} conversation(s)`;
  });
}

export async function cmdAdd(name, opts = {}) {
  await requireName(name);
  const path = opts.profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig, saveProfilesConfig } = await proxyLib();
  const { profileAccount, runInAccount } = await core();
  const scope = profileAccount(name);
  mkdirSync(scope.dir, { recursive: true, mode: 0o700 });

  // Credentials: --secrets copies a secrets.json; inline flags write one;
  // otherwise keep an existing file or prompt for one.
  if (opts.secrets) {
    if (!existsSync(opts.secrets)) throw new Error(`--secrets file not found: ${opts.secrets}`);
    copyFileSync(opts.secrets, scope.secretsFile);
  } else if (opts.email || opts.password || opts.mfa || !existsSync(scope.secretsFile)) {
    const creds = {
      email: opts.email ?? (await prompt("email: ")),
      password: opts.password ?? (await prompt("password: ", true)),
      mfaSecret: opts.mfa ?? (await prompt("mfa seed (base32): ", true)),
    };
    writeFileSync(scope.secretsFile, JSON.stringify(creds, null, 2), { mode: 0o600 });
  }

  const config = loadProfilesConfig(path);
  const first = Object.keys(config.profiles).length === 0;

  // Sign in headlessly BEFORE saving to profiles.json, so a bad credential never
  // leaves an enabled, broken live profile. On failure the profile is saved
  // enabled:false (recorded, but not served) and the error is reported.
  let signInError = null;
  if (opts.signIn !== false) {
    const { getToken } = await core();
    const sign = opts.sign ?? (() => runInAccount(scope, () => getToken()));
    try {
      await sign();
    } catch (err) {
      signInError = err;
    }
  }

  const enabled = !signInError;
  config.profiles[name] = {
    ...(config.profiles[name] ?? {}),
    enabled,
    ...(opts.nativeAgent ? { nativeMcpAgentId: opts.nativeAgent } : {}),
  };
  if (enabled && (first || !config.profiles[config.default])) config.default = name;
  saveProfilesConfig(path, config);

  if (signInError) {
    throw new Error(`Sign-in failed for profile ${name}; saved it as disabled (enable it after fixing the credentials). ${signInError.message}`);
  }
  return `Added profile ${name}${config.default === name ? " (default)" : ""}.`;
}

export async function cmdRemove(name, opts = {}) {
  await requireName(name);
  const path = opts.profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig, saveProfilesConfig } = await proxyLib();
  const { profileAccount } = await core();
  const config = loadProfilesConfig(path);
  delete config.profiles[name];
  if (config.default === name) config.default = Object.keys(config.profiles)[0] ?? "default";
  saveProfilesConfig(path, config);

  // Drop the conversation pins for this profile.
  const convPath = conversationsFile(path);
  const conv = readJson(convPath, {});
  let changed = false;
  for (const [key, p] of Object.entries(conv)) {
    // `{ profile, at }`, or a plain profile name (the old format).
    if ((typeof p === "string" ? p : p?.profile) === name) {
      delete conv[key];
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(convPath, conv);

  if (opts.purge) rmSync(profileAccount(name).dir, { recursive: true, force: true });
  return `Removed profile ${name}${opts.purge ? " (purged its directory)" : ""}.`;
}

export async function cmdSetEnabled(name, enabled, opts = {}) {
  await requireName(name);
  const path = opts.profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig, saveProfilesConfig } = await proxyLib();
  const config = loadProfilesConfig(path);
  if (!config.profiles[name]) throw new Error(`No such profile: ${name}`);
  config.profiles[name].enabled = enabled;
  saveProfilesConfig(path, config);
  return `${enabled ? "Enabled" : "Disabled"} profile ${name}.`;
}

export async function cmdSetDefault(name, opts = {}) {
  await requireName(name);
  const path = opts.profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig, saveProfilesConfig } = await proxyLib();
  const config = loadProfilesConfig(path);
  if (!config.profiles[name]) throw new Error(`No such profile: ${name}`);
  config.default = name;
  saveProfilesConfig(path, config);
  return `Default profile is now ${name}.`;
}

export async function cmdUsage({ profilesFile, names: wanted = ["all"] } = {}) {
  const path = profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig } = await proxyLib();
  const { profileAccount, readMeteringSnapshot, METERED_BUDGETS, meteredAllowance } = await core();
  const config = loadProfilesConfig(path);
  const all = Object.keys(config.profiles);
  if (all.length === 0) return ["No profiles configured."];
  const names = wanted.includes("all") ? all : [...new Set(wanted)];
  for (const n of names) if (!config.profiles[n]) throw new Error(`No such profile: ${n}`);
  const { readLedger, activeWalls } = await core();
  const lines = [];
  for (const name of names) {
    const scope = profileAccount(name);
    const ledger = readLedger(scope);
    for (const [key, w] of Object.entries(activeWalls(ledger))) {
      lines.push(`${name}: OUT ${w.model ?? key} (${w.window}) until ${w.resetsAt} — ${w.message.slice(0, 120)}`);
    }
    for (const [budget, u] of Object.entries(ledger.usage)) {
      const label = METERED_BUDGETS[budget]?.label ?? budget;
      lines.push(`${name}: ${label} used by this proxy: ${u.dayUsed} on ${u.day}, ${u.weekUsed} since ${u.week}`);
    }
    const snap = readMeteringSnapshot(scope);
    if (!snap) {
      lines.push(`${name}: no metering recorded yet (run a paid-scenario turn).`);
      continue;
    }
    const parts = [];
    for (const [budget, { label }] of Object.entries(METERED_BUDGETS)) {
      const left = meteredAllowance(snap.metering, budget);
      if (left) parts.push(`${label} ${left.daily ?? "?"}/day ${left.weekly ?? "?"}/week`);
    }
    lines.push(`${name} (as of ${snap.updatedAt}): ${parts.length ? parts.join("; ") : "no metered budgets"}`);
  }
  return lines;
}

// --- Proxy lifecycle (proxyctl external mode) ---

async function lifecyclePaths() {
  const { configDir } = await core();
  const dir = configDir();
  return { dir, pidFile: join(dir, "proxy.pid"), outFile: join(dir, "proxy.out"), envFile: join(dir, "prod.env") };
}

/** KEY=VALUE lines (comments, blanks, optional `export `, simple quotes). */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, eq).trim()] = v;
  }
  return out;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runningPid() {
  const { pidFile } = await lifecyclePaths();
  const pid = Number(readJson(pidFile, null)?.pid);
  return pid > 0 && alive(pid) ? pid : null;
}

async function setEnabledMany(names, enabled) {
  const out = [];
  for (const n of names) out.push(await cmdSetEnabled(n, enabled));
  return out;
}

/** The proxy's environment: prod.env under the caller's env (the caller wins). */
async function proxyEnv() {
  const { envFile } = await lifecyclePaths();
  const fileEnv = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf-8")) : {};
  return { M365_PROFILES: "1", ...fileEnv, ...process.env };
}

export async function cmdStart(names = ["all"]) {
  const out = names.includes("all") ? [] : await setEnabledMany(names, true);
  const existing = await runningPid();
  if (existing) return [...out, `proxy already running (pid ${existing})`];
  const { dir, pidFile, outFile } = await lifecyclePaths();
  const env = await proxyEnv();
  const port = String(env.PORT || "4141");
  env.PORT = port;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(outFile, "a", 0o600);
  const child = spawn(process.execPath, [join(REPO, "packages", "proxy", "bin", "m365-proxy.mjs")], {
    cwd: REPO,
    env,
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  writeJsonAtomic(pidFile, { pid: child.pid, port: Number(port), startedAt: new Date().toISOString(), repo: REPO });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!alive(child.pid)) throw new Error(`proxy exited during startup; see ${outFile}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return [...out, `proxy started (pid ${child.pid}) on :${port}`];
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`proxy not healthy on :${port} after 30s; see ${outFile}`);
}

export async function cmdStop(names = ["all"]) {
  if (!names.includes("all")) return setEnabledMany(names, false);
  const pid = await runningPid();
  const { pidFile } = await lifecyclePaths();
  if (!pid) {
    rmSync(pidFile, { force: true });
    return ["proxy not running"];
  }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(pidFile, { force: true });
  return [`proxy stopped (pid ${pid})`];
}

export async function cmdStatus({ profilesFile } = {}) {
  const { pidFile } = await lifecyclePaths();
  const pid = await runningPid();
  const port = readJson(pidFile, null)?.port ?? Number(process.env.PORT || 4141);
  const lines = [`gateway: ${pid ? "up" : "down"} on :${port}${pid ? ` (pid ${pid})` : " (no process)"}`];
  const path = profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig } = await proxyLib();
  const { profileAccount, readLedger, activeWalls } = await core();
  const config = loadProfilesConfig(path);
  for (const [name, e] of Object.entries(config.profiles)) {
    const walls = Object.entries(activeWalls(readLedger(profileAccount(name)))).map(([k, w]) => `${w.model ?? k} out until ${w.resetsAt}`);
    const state = e.enabled ? (pid ? "up" : "down") : "disabled";
    lines.push(`${name}: ${state} on :${port}${name === config.default ? " (default)" : ""}${walls.length ? ` [${walls.join("; ")}]` : ""}`);
  }
  return lines;
}

// --- Harness sync ---

/** pi's agent dir: M365_PI_AGENT_DIR, else PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export function piAgentDir(env = process.env) {
  const configured = env.M365_PI_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return resolve(configured);
  return join(env.HOME?.trim() || homedir(), ".pi", "agent");
}

/** The proxy key a client must send: M365_PROXY_KEY, else M365_PROXY_KEY_FILE's contents. */
export function proxyKeyFrom(env) {
  const direct = env.M365_PROXY_KEY?.trim();
  if (direct) return direct;
  const file = env.M365_PROXY_KEY_FILE?.trim();
  if (!file) return undefined;
  const key = readFileSync(file, "utf-8").trim();
  if (!key) throw new Error(`M365_PROXY_KEY_FILE (${file}) is empty`);
  return key;
}

/** Bare model ids from a /v1/models payload, deduplicated, in served order. The
 *  proxy routes a bare id to the conversation's profile, so `<profile>/<model>`
 *  ids (if a build ever lists them) only clutter the harness picker. */
export function bareModelIds(payload) {
  const ids = (payload?.data ?? []).flatMap((m) => (typeof m?.id === "string" && !m.id.includes("/") ? [m.id] : []));
  return [...new Set(ids)];
}

/** Write (or replace) pi's `m365` provider in models.json, keeping every other
 *  provider and top-level key untouched. Atomic, so pi never reads half a file. */
export function writePiModels(agentDir, baseUrl, ids, apiKey = "not-needed") {
  const target = join(agentDir, "models.json");
  mkdirSync(agentDir, { recursive: true });
  const existing = readJson(target, {});
  const providers = existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers)
    ? existing.providers
    : {};
  const next = {
    ...existing,
    providers: {
      ...providers,
      m365: {
        api: "openai-completions",
        apiKey,
        baseUrl,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, supportsUsageInStreaming: false },
        models: ids.map((id) => ({ id, name: id })),
      },
    },
  };
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  return target;
}

/** Discover the running proxy's models and write them to pi's `m365` provider,
 *  replacing the previous list (added models appear, retired ones disappear). */
export async function cmdSync({ env, fetchImpl = fetch, agentDir } = {}) {
  const e = env ?? (await proxyEnv());
  const { pidFile } = await lifecyclePaths();
  const port = readJson(pidFile, null)?.port ?? Number(e.PORT || 4141);
  const baseUrl = `http://localhost:${port}/v1`;
  const key = proxyKeyFrom(e);
  const res = await fetchImpl(`${baseUrl}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`model discovery at ${baseUrl}/models returned ${res.status} ${res.statusText}`);
  const ids = bareModelIds(await res.json());
  if (ids.length === 0) throw new Error(`${baseUrl}/models returned no usable models`);
  const target = writePiModels(agentDir ?? piAgentDir(e), baseUrl, ids, key ?? "not-needed");
  return [`wrote ${ids.length} model(s) to ${target}`];
}

async function requireName(name) {
  const { validateProfileName } = await core();
  validateProfileName(name);
}

function prompt(question, hidden = false) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  if (hidden) {
    const mute = (s) => {
      if (s.includes("\n") || s.includes("\r")) process.stdout.write("\n");
    };
    rl._writeToOutput = () => mute("");
  }
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer.trim());
  }));
}

/** Boolean flags; every other `--flag` takes the next argument as its value. */
const BOOL_FLAGS = new Set(["purge", "no-signin", "pi-only"]);
/** The flags each command accepts. Anything else is an error, never silently
 *  swallowed (a stray `--port 4143` used to eat its value and do nothing). */
const ALLOWED_FLAGS = {
  add: ["email", "password", "mfa", "mfa-secret", "secrets", "native-agent", "no-signin"],
  rm: ["purge"],
  remove: ["purge"],
  // Accepted for the integration CLI's spelling; this build only syncs pi.
  sync: ["pi-only"],
};
/** Integration-era flags with no meaning in one in-process proxy. */
const RETIRED_FLAGS = {
  port: "every profile is served on the one proxy port (PORT in prod.env)",
  "data-dir": "a profile's directory is always <config>/profiles/<name>",
  agent: "the Copilot Studio agent id is per profile (agent-id.json); use --native-agent for the native-MCP harness agent",
};

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (BOOL_FLAGS.has(key)) flags[key] = true;
    else if (eq > 0) flags[key] = a.slice(eq + 1);
    else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`--${key} needs a value`);
      flags[key] = v;
      i++;
    }
  }
  return { positional, flags };
}

function checkFlags(cmd, flags) {
  const allowed = new Set(ALLOWED_FLAGS[cmd] ?? []);
  for (const key of Object.keys(flags)) {
    if (allowed.has(key)) continue;
    if (RETIRED_FLAGS[key]) throw new Error(`--${key} is not used by this build: ${RETIRED_FLAGS[key]}.`);
    throw new Error(`Unknown flag for ${cmd ?? "(no command)"}: --${key}`);
  }
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [cmd, name] = positional;
  const targets = positional.length > 1 ? positional.slice(1) : ["all"];
  checkFlags(cmd, flags);
  switch (cmd) {
    case "start":
      return cmdStart(targets);
    case "stop":
      return cmdStop(targets);
    case "restart":
      if (targets.includes("all")) await cmdStop(["all"]);
      return cmdStart(targets);
    case "status":
      return cmdStatus();
    case "list":
    case "ls":
      return cmdList();
    case "add":
      return [await cmdAdd(name, {
        email: flags.email,
        password: flags.password,
        mfa: flags.mfa ?? flags["mfa-secret"],
        secrets: flags.secrets && resolve(flags.secrets),
        nativeAgent: flags["native-agent"],
        signIn: !flags["no-signin"],
      })];
    case "rm":
    case "remove":
      return [await cmdRemove(name, { purge: !!flags.purge })];
    case "sync":
      return cmdSync();
    case "enable":
      return [await cmdSetEnabled(name, true)];
    case "disable":
      return [await cmdSetEnabled(name, false)];
    case "default":
      return [await cmdSetDefault(name)];
    case "usage":
      return cmdUsage({ names: targets });
    default:
      return [
        "Usage: pnpm profiles <list|add|rm|enable|disable|default|usage|sync|start|stop|restart|status> [name...] [flags]",
        "  add <name> [--email E --password P --mfa SEED] [--secrets FILE] [--native-agent T_...] [--no-signin]",
        "  rm <name> [--purge]",
        "  usage [all|<name>...]",
        "  sync          write the running proxy's models to pi's m365 provider",
      ];
  }
}

// Run only when invoked directly, not when imported by a test.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
    .then((lines) => {
      for (const l of lines) console.log(l);
    })
    .catch((err) => {
      console.error(err.message ?? err);
      process.exit(1);
    });
}
