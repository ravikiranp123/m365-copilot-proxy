#!/usr/bin/env node
// Manage in-process profiles (M365_PROFILES=1). Each profile is a directory
// under ~/.config/opencode-m365/profiles/<name>/ (secrets.json, msal-cache.json,
// browser-profile/, agent-id.json) plus an entry in profiles.json.
//
//   pnpm profiles list
//   pnpm profiles add <name> [--email E --password P --mfa SEED] [--no-signin]
//   pnpm profiles rm <name> [--purge]
//   pnpm profiles enable <name>
//   pnpm profiles disable <name>
//   pnpm profiles default <name>
//   pnpm profiles usage
//
// `add` writes secrets.json then signs in headlessly, so a bad credential fails
// now rather than on the first request. The running proxy reloads profiles.json
// on change, so enable/disable/default/add/rm take effect without a restart.
//
// Named .mjs (not profiles.ts) to match the repo's other CLIs (harness-install,
// harness-grant), which run as Node ESM and import the built dist.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

  // Write secrets.json unless one is already there and no credentials were given.
  if (opts.email || opts.password || opts.mfa || !existsSync(scope.secretsFile)) {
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
  config.profiles[name] = { ...(config.profiles[name] ?? {}), enabled };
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
    if (p === name) {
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

export async function cmdUsage({ profilesFile } = {}) {
  const path = profilesFile ?? (await resolveProfilesFile());
  const { loadProfilesConfig } = await proxyLib();
  const { profileAccount, readMetering, METERED_BUDGETS, meteredAllowance } = await core();
  const config = loadProfilesConfig(path);
  const names = Object.keys(config.profiles);
  if (names.length === 0) return ["No profiles configured."];
  const lines = [];
  for (const name of names) {
    const snap = readMetering(profileAccount(name));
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

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--purge" || a === "--no-signin") flags[a.replace(/^--/, "").replace(/-/g, "")] = true;
    else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
    else positional.push(a);
  }
  return { positional, flags };
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [cmd, name] = positional;
  switch (cmd) {
    case "list":
      return cmdList();
    case "add":
      return [await cmdAdd(name, { email: flags.email, password: flags.password, mfa: flags.mfa, signIn: !flags.nosignin })];
    case "rm":
    case "remove":
      return [await cmdRemove(name, { purge: !!flags.purge })];
    case "enable":
      return [await cmdSetEnabled(name, true)];
    case "disable":
      return [await cmdSetEnabled(name, false)];
    case "default":
      return [await cmdSetDefault(name)];
    case "usage":
      return cmdUsage();
    default:
      return [
        "Usage: pnpm profiles <list|add|rm|enable|disable|default|usage> [name] [flags]",
        "  add <name> [--email E --password P --mfa SEED] [--no-signin]",
        "  rm <name> [--purge]",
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
