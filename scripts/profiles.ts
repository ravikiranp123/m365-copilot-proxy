#!/usr/bin/env tsx
/**
 * Account-profile manager.
 *
 * One M365 identity per proxy process: credentials, MSAL cache, agent and log
 * all live in the profile's data dir. Clients address a profile with
 * `<profile>/<model>` (or `m365/<profile>/<model>`) against any proxy port;
 * the proxy forwards to the port that owns that profile.
 *
 * Usage:
 *   pnpm profiles list
 *   pnpm profiles add h2564 --port 4143 --agent T_... --secrets secrets.h2564.json
 *   pnpm profiles start h2564
 *   pnpm profiles start all
 *   pnpm profiles status
 *   pnpm profiles usage [name...|all]
 *   pnpm profiles stop all
 *   pnpm profiles sync
 *   pnpm profiles env h2564
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv, stripVTControlCharacters } from "node:util";
import YAML from "yaml";
import type { UsageSnapshot } from "./metering-types.js";

import {
  DEFAULT_PROFILES_FILE,
  loadProfileRegistry,
  loadRawProfileRegistry,
  profilesFilePath,
  resolveDataDir,
  resolveDefaultKeyword,
  resolveProfileRoutingMode,
  validateNonOverlappingDataDirs,
  type ProfileConfig,
  type ProfileRegistry,
  type ProfileRoutingMode,
} from "../packages/proxy-lib/src/profiles.js";
import {
  buildManagedGatewayEnv,
  buildManagedWorkerEnv,
  defaultProfileDataDir,
  managedBaseEnvFrom,
  profileDataDirOf,
  profileDebugLogFile,
  profileLogFile,
  profilePidFile,
} from "../packages/proxy-lib/src/worker-env.js";

const ROOT = process.cwd();
const PROXY_ENTRY = join(ROOT, "packages/proxy/bin/m365-proxy.mjs");
const BUILT_ENTRY = join(ROOT, "packages/proxy/.output/server/index.mjs");
const GATEWAY_DATA_DIR = resolveDataDir("~/.config/opencode-m365-gateway");
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CHAT_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED_PROFILE_NAMES = new Set(["all", "gateway"]);

type Args = { _: string[]; flags: Record<string, string | boolean | string[]> };

function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      _.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      const prev = flags[key];
      flags[key] = prev === undefined ? next : [...(Array.isArray(prev) ? prev : [String(prev)]), next];
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { _, flags };
}

function flag(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}

function flagAll(args: Args, name: string): string[] {
  const v = args.flags[name];
  if (Array.isArray(v)) return v;
  return typeof v === "string" ? [v] : [];
}

function boolFlag(args: Args, name: string): boolean {
  return args.flags[name] === true || args.flags[name] === "true";
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function registryPath(): string {
  return profilesFilePath();
}

// `raw` preserves the top-level `defaults` block and compact profiles so a
// following writeRegistry round-trips without flattening shared config onto
// every account. Mutating commands (add/rm) pass raw; read-only/start paths
// take the resolved form so worker env sees inherited defaults.
function readRegistry(required = true, raw = false): ProfileRegistry {
  const path = registryPath();
  if (!existsSync(path)) {
    if (!required) return { profiles: {} };
    fail(
      `no profile registry at ${path}.\n` +
        `Create one with \`pnpm profiles add <name> --port <port>\` (a template lives in ${DEFAULT_PROFILES_FILE.replace(/\.json$/, ".example.json")}).`,
    );
  }
  return raw ? loadRawProfileRegistry(path) : loadProfileRegistry(path);
}

function writeRegistry(registry: ProfileRegistry): void {
  const path = registryPath();
  mkdirSync(dirname(path), { recursive: true });
  const body = { $schema: "./profiles.schema.json", ...registry, profiles: registry.profiles };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
}

function dataDirOf(name: string, profile: ProfileConfig): string {
  return profileDataDirOf(name, profile);
}

function defaultDataDir(name: string): string {
  // Never inside the repo by default: credentials/MSAL-cache/logs are sensitive
  // and an in-repo dir gets walked by anything scanning the project tree (editors,
  // LLM tools, `git add -A` typos).
  return defaultProfileDataDir(name);
}

function pidFile(name: string, profile: ProfileConfig): string {
  return profilePidFile(name, profile);
}

function logFile(name: string, profile: ProfileConfig): string {
  return profileLogFile(name, profile);
}

function debugLogFile(name: string, profile: ProfileConfig): string {
  return profileDebugLogFile(name, profile);
}

function readPid(file: string): number | undefined {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/**
 * The proxy may have been started before profiles existed (or by another
 * shell). Find the listener so `list`/`stop`/`start` can adopt it instead of
 * claiming nothing is running. Returns undefined when lsof is unavailable.
 */
function findPidOnPort(port: number): number | undefined {
  try {
    const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const pid = Number(out.split("\n")[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function persistPid(pidPath: string, pid: number): void {
  securePrivateDirectory(dirname(pidPath));
  writeFileSync(pidPath, String(pid), { mode: 0o600 });
  chmodSync(pidPath, 0o600);
}

function effectivePid(name: string, profile: ProfileConfig): number | undefined {
  const path = pidFile(name, profile);
  const pid = readPid(path);
  if (alive(pid)) return pid;
  const found = findPidOnPort(profile.port);
  if (found) {
    try {
      persistPid(path, found);
    } catch {
      /* best effort */
    }
  }
  return found;
}

async function healthy(port: number, timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function effectiveGatewayPid(
  port: number,
  pidPath = join(GATEWAY_DATA_DIR, "gateway.pid"),
): number | undefined {
  const pid = readPid(pidPath);
  if (alive(pid)) return pid;
  const found = findPidOnPort(port);
  if (found) {
    try {
      persistPid(pidPath, found);
    } catch {
      /* best effort */
    }
  }
  return found;
}

function hasSecrets(dir: string): boolean {
  return existsSync(join(dir, "secrets.json"));
}

function nextPort(registry: ProfileRegistry): number {
  const ports = Object.values(registry.profiles)
    .map((p) => p.port)
    .filter((p): p is number => typeof p === "number" && Number.isFinite(p));
  return Math.max(4141, ...ports) + 1;
}

function validName(name: string): boolean {
  return PROFILE_NAME.test(name) && !RESERVED_PROFILE_NAMES.has(name);
}

type ProfileState = {
  name: string;
  profile: ProfileConfig;
  dataDir: string;
  pid: number | undefined;
  healthy: boolean;
  running: boolean;
  runningLabel: string;
};

async function profileStates(registry: ProfileRegistry): Promise<ProfileState[]> {
  const states: ProfileState[] = [];

  for (const [name, profile] of Object.entries(registry.profiles)) {
    const pid = effectivePid(name, profile);
    const up = await healthy(profile.port);
    states.push({
      name,
      profile,
      dataDir: dataDirOf(name, profile),
      pid,
      healthy: up,
      running: Boolean(pid) || up,
      runningLabel: pid ? `yes (pid ${pid})` : up ? "yes (unmanaged)" : "no",
    });
  }

  return states;
}

// --- commands ---------------------------------------------------------------

async function cmdList(): Promise<void> {
  const registry = readRegistry();
  const states = await profileStates(registry);
  if (states.length === 0) {
    console.log("No profiles. Add one with `pnpm profiles add <name> --port <port>`.");
    return;
  }
  const rows = states.map(({ name, profile, dataDir, runningLabel }) => ({
    name,
    port: String(profile.port ?? "-"),
    running: runningLabel,
    agent: profile.env?.M365_AGENT_ID ? "yes" : "-",
    secrets: hasSecrets(dataDir) ? "yes" : "MISSING",
    dataDir,
  }));
  const widths = {
    name: Math.max(4, ...rows.map((r) => r.name.length)),
    port: 4,
    running: Math.max(7, ...rows.map((r) => r.running.length)),
    agent: 5,
    secrets: 7,
  };
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(
    `${pad("NAME", widths.name)}  ${pad("PORT", widths.port)}  ${pad("RUNNING", widths.running)}  ${pad("AGENT", widths.agent)}  ${pad("SECRETS", widths.secrets)}  DATA DIR`,
  );
  for (const r of rows) {
    console.log(
      `${pad(r.name, widths.name)}  ${pad(r.port, widths.port)}  ${pad(r.running, widths.running)}  ${pad(r.agent, widths.agent)}  ${pad(r.secrets, widths.secrets)}  ${r.dataDir}`,
    );
  }
}

function cmdAdd(args: Args): void {
  const name = args._[1];
  if (!name) fail("usage: pnpm profiles add <name> [--port N] [--agent T_...] [--secrets path] [--data-dir path]");
  if (!validName(name)) fail(`invalid profile name "${name}" (use letters, digits, dot, dash, underscore)`);

  const registry = readRegistry(false, true);
  if (registry.profiles[name]) fail(`profile "${name}" already exists`);

  const port = Number(flag(args, "port") ?? nextPort(registry));
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`invalid port "${flag(args, "port")}"`);
  for (const [other, p] of Object.entries(registry.profiles)) {
    if (p.port === port) fail(`port ${port} is already used by profile "${other}"`);
  }

  const dataDir = flag(args, "data-dir") ?? defaultDataDir(name);
  const absDataDir = resolveDataDir(dataDir);
  mkdirSync(absDataDir, { recursive: true });

  // Credentials: inline --email/--password, or --secrets, or
  // secrets.<name>.json / secrets.json.
  const target = join(absDataDir, "secrets.json");
  const email = flag(args, "email");
  const password = flag(args, "password");
  const mfaSecret = flag(args, "mfa-secret");
  if (email || password) {
    if (!email || !password) fail("--email and --password must be given together");
    writeFileSync(
      target,
      `${JSON.stringify({ email, password, mfaSecret: mfaSecret ?? "" }, null, 2)}\n`,
      { mode: 0o600 },
    );
    console.log(`wrote credentials for ${email} -> ${target}`);
  } else if (!existsSync(target)) {
    const secretsArg = flag(args, "secrets");
    const candidates = secretsArg
      ? [resolve(ROOT, secretsArg)]
      : [join(ROOT, `secrets.${name}.json`), join(ROOT, "secrets.json")];
    const source = candidates.find((c) => existsSync(c));
    if (source) {
      copyFileSync(source, target);
      console.log(`copied credentials ${source} -> ${target}`);
    }
  }

  const env: Record<string, string> = {};
  const nativeAgent = flag(args, "native-agent");
  if (nativeAgent) env.M365_NATIVE_MCP_AGENT_ID = nativeAgent;
  const agent = flag(args, "agent");
  if (agent) env.M365_AGENT_ID = agent;
  const framing = flag(args, "framing");
  if (framing) env.M365_FRAMING_VARIANT = framing;

  registry.profiles[name] = {
    port,
    dataDir,
    ...(Object.keys(env).length ? { env } : {}),
    ...(flag(args, "notes") ? { notes: flag(args, "notes") } : {}),
  };
  writeRegistry(registry);

  console.log(`added profile "${name}"`);
  console.log(`  port     ${port}`);
  console.log(`  data dir ${absDataDir}`);
  console.log(`  agent    ${env.M365_AGENT_ID ?? "(none — auto-provisioned)"}`);
  console.log(`  secrets  ${hasSecrets(absDataDir) ? "ok" : "MISSING — put credentials at " + join(absDataDir, "secrets.json")}`);
  console.log("");
  console.log(`Next: pnpm build && pnpm profiles start ${name}`);
  console.log(`Then sync: pnpm profiles sync`);
}

function cmdRm(args: Args): void {
  let name = args._[1];
  if (!name) fail("usage: pnpm profiles rm <name> [--purge]");
  const registry = readRegistry(true, true);
  name = resolveDefaultKeyword(name, registry);
  const profile = registry.profiles[name];
  if (!profile) fail(`unknown profile "${name}"`);

  const pid = readPid(pidFile(name, profile));
  if (alive(pid)) fail(`profile "${name}" is running (pid ${pid}); stop it first`);

  delete registry.profiles[name];
  writeRegistry(registry);
  console.log(`removed profile "${name}"`);

  if (boolFlag(args, "purge")) {
    const dir = dataDirOf(name, profile);
    if (dir === homedir() || dir === "/") fail(`refusing to purge ${dir}`);
    rmSync(dir, { recursive: true, force: true });
    console.log(`purged ${dir}`);
  } else {
    console.log(`kept ${dataDirOf(name, profile)} (use --purge to delete credentials and logs)`);
  }
}

export interface ManagedProcessSpec {
  name: string;
  role: "gateway" | "worker";
  port: number;
  pidPath: string;
  logPath: string;
  env: Record<string, string>;
}

export interface ManagedProcessStart {
  name: string;
  pid: number;
  port: number;
  pidPath: string;
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface ManagedStartResult {
  started: ManagedProcessStart[];
  failures: string[];
}

export function validateManagedTopology(
  registry: ProfileRegistry,
  gatewayDir = GATEWAY_DATA_DIR,
): void {
  if (!registry.routing) throw new Error("managed profile topology requires routing.port");
  if (registry.routing.mode !== "fixed" && registry.routing.mode !== "auto") {
    throw new Error('routing mode must be "fixed" or "auto"');
  }
  if (Object.keys(registry.profiles).length === 0) throw new Error("managed profile topology requires at least one worker");
  if (!Number.isInteger(registry.routing.port) || registry.routing.port < 1 || registry.routing.port > 65535) {
    throw new Error("routing gateway has an invalid port");
  }
  const ports = new Map<number, string>();
  for (const [name, profile] of Object.entries(registry.profiles)) {
    if (!PROFILE_NAME.test(name) || RESERVED_PROFILE_NAMES.has(name) || name.trim() !== name) {
      throw new Error(`invalid or reserved profile name ${JSON.stringify(name)}`);
    }
    if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
      throw new Error(`profile "${name}" has an invalid port`);
    }
    const owner = ports.get(profile.port);
    if (owner) throw new Error(`profiles "${owner}" and "${name}" share port ${profile.port}`);
    ports.set(profile.port, name);
  }
  const gatewayOwner = ports.get(registry.routing.port);
  if (gatewayOwner) throw new Error(`gateway and profile "${gatewayOwner}" share port ${registry.routing.port}`);
  const directories = Object.fromEntries([
    ...Object.entries(registry.profiles).map(([name, profile]) => [name, dataDirOf(name, profile)] as const),
    ["gateway", resolve(gatewayDir)] as const,
  ]);
  validateNonOverlappingDataDirs(directories);
}

function securePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

let projectDotenv: Record<string, string> | undefined;

function projectDotenvEnv(): Record<string, string> {
  if (projectDotenv) return projectDotenv;
  const path = join(ROOT, ".env");
  const parsed = existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") values[key] = value;
  }
  projectDotenv = values;
  return values;
}

function buildWorkerEnv(
  name: string,
  profile: ProfileConfig,
  registryFile: string,
): Record<string, string> {
  const baseEnv = managedBaseEnvFrom(projectDotenvEnv(), process.env, false);
  return buildManagedWorkerEnv(name, profile, registryFile, baseEnv);
}

function buildGatewayEnv(
  registryFile: string,
  port: number,
  routingMode: ProfileRoutingMode,
  gatewayDir: string,
): Record<string, string> {
  const baseEnv = managedBaseEnvFrom(projectDotenvEnv(), process.env, true);
  return buildManagedGatewayEnv(registryFile, port, routingMode, gatewayDir, baseEnv);
}

export function buildManagedProcessSpecs(
  registry: ProfileRegistry,
  registryFile: string,
  names: string[],
  includeGateway: boolean,
  gatewayDir = GATEWAY_DATA_DIR,
): ManagedProcessSpec[] {
  validateManagedTopology(registry, gatewayDir);
  const resolvedNames = names.map((name) => resolveDefaultKeyword(name, registry));
  if (new Set(resolvedNames).size !== resolvedNames.length) throw new Error("managed process list contains duplicate profiles");
  const unknown = resolvedNames.find((name) => !Object.hasOwn(registry.profiles, name));
  if (unknown) throw new Error(`unknown profile ${JSON.stringify(unknown)}`);
  const registryPath = resolve(registryFile);
  const specs: ManagedProcessSpec[] = [];
  for (const name of resolvedNames) {
    const profile = registry.profiles[name]!;
    specs.push({
      name,
      role: "worker",
      port: profile.port,
      pidPath: pidFile(name, profile),
      logPath: logFile(name, profile),
      env: buildWorkerEnv(name, profile, registryPath),
    });
  }
  if (includeGateway) {
    securePrivateDirectory(gatewayDir);
    specs.push({
      name: "gateway",
      role: "gateway",
      port: registry.routing!.port,
      pidPath: join(gatewayDir, "gateway.pid"),
      logPath: join(gatewayDir, "gateway.log"),
      env: buildGatewayEnv(registryPath, registry.routing!.port, registry.routing!.mode, gatewayDir),
    });
  }
  return specs;
}

async function waitForManagedHealth(
  spec: ManagedProcessSpec,
  child: ChildProcess,
  timeoutMs: number,
  intervalMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`process exited before becoming healthy (code ${child.exitCode ?? child.signalCode})`);
    }
    if (await healthy(spec.port, Math.min(500, intervalMs * 2))) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`process exited before becoming healthy (code ${child.exitCode ?? child.signalCode})`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  child.kill("SIGTERM");
  throw new Error(`process did not become healthy within ${timeoutMs}ms`);
}

export async function startProcessSpecs(
  specs: ManagedProcessSpec[],
  options: {
    entry?: string;
    foreground?: boolean;
    readinessTimeoutMs?: number;
    readinessIntervalMs?: number;
  } = {},
): Promise<ManagedStartResult> {
  const entry = options.entry ?? PROXY_ENTRY;
  const readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
  const readinessIntervalMs = options.readinessIntervalMs ?? 200;

  const outcomes = await Promise.all(specs.map(async (spec) => {
    let child: ChildProcess | undefined;
    let pid: number | undefined;
    let childExited = false;
    let fd: number | undefined;

    try {
      securePrivateDirectory(dirname(spec.pidPath));
      securePrivateDirectory(dirname(spec.logPath));
      // Reserve a private pid-file path before the listener can come up. The
      // actual child pid is written immediately after spawn returns it.
      const pidFd = openSync(spec.pidPath, "w", 0o600);
      fchmodSync(pidFd, 0o600);
      closeSync(pidFd);
      if (!options.foreground) {
        fd = openSync(spec.logPath, "a", 0o600);
        fchmodSync(fd, 0o600);
      }
      child = spawn(process.execPath, [entry], {
        cwd: ROOT,
        env: spec.env,
        detached: !options.foreground,
        stdio: options.foreground ? "inherit" : ["ignore", fd!, fd!],
      });
      if (fd !== undefined) {
        closeSync(fd);
        fd = undefined;
      }
      const exited = once(child, "exit").then(
        ([code, signal]) => ({ code, signal }),
        () => ({ code: child!.exitCode ?? 1, signal: child!.signalCode }),
      );
      child.once("exit", () => { childExited = true; });
      pid = child.pid;
      if (!pid) {
        const exit = await exited;
        rmSync(spec.pidPath, { force: true });
        return { failure: `${spec.name}: child process did not start (code ${exit.code ?? exit.signal})` };
      }

      persistPid(spec.pidPath, pid);
      if (!options.foreground) child.unref();
      await waitForManagedHealth(spec, child, readinessTimeoutMs, readinessIntervalMs);
      return { started: { name: spec.name, pid, port: spec.port, pidPath: spec.pidPath, child, exited } };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      if (pid && child && !childExited) await stopPid(pid, spec.pidPath, 1_000);
      else rmSync(spec.pidPath, { force: true });
      return { failure: `${spec.name}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }));

  const result: ManagedStartResult = { started: [], failures: [] };
  for (const outcome of outcomes) {
    if (outcome.started) result.started.push(outcome.started);
    else if (outcome.failure) result.failures.push(outcome.failure);
  }
  return result;
}

export async function stopPid(pid: number, pidPath: string, timeoutMs = 8_000): Promise<void> {
  if (!alive(pid)) {
    rmSync(pidPath, { force: true });
    return;
  }
  process.kill(pid, "SIGTERM");
  if (!(await waitForExit(pid, timeoutMs))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* process exited between checks */
    }
    await waitForExit(pid, 2_000);
  }
  rmSync(pidPath, { force: true });
}

async function awaitForegroundProcesses(started: ManagedProcessStart[]): Promise<void> {
  const exits = await Promise.all(started.map((process) => process.exited));
  const failure = exits.find(({ code, signal }) => code !== 0 || signal !== null);
  if (failure) process.exitCode = failure.code ?? 1;
}

function startEnv(name: string, profile: ProfileConfig): Record<string, string> {
  const dir = dataDirOf(name, profile);
  mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  Object.assign(env, profile.env ?? {});

  env.PORT = String(profile.port);
  env.NITRO_PORT = String(profile.port);
  env.M365_PROFILE = name;
  // Absolute paths: the log module resolves relative M365_LOG_FILE against the
  // global config dir, so a profile's log must be pinned to its own data dir.
  env.M365_LOG_FILE = debugLogFile(name, profile);
  env.M365_FRAME_DIR = join(dir, "frames");
  env.M365_SECRETS_FILE = join(dir, "secrets.json");
  env.M365_CACHE_FILE = join(dir, "msal-cache.json");
  env.M365_BROWSER_PROFILE = join(dir, "browser-profile");

  // `.env` must not leak another profile's agent into an agent-less profile.
  if (!profile.env?.M365_AGENT_ID) delete env.M365_AGENT_ID;

  // Credit-safety + policy invariants the managed path (buildManagedWorkerEnv)
  // enforces, applied here too so a standalone `pnpm profiles start` isn't a
  // weaker path: chat-only backends keep credit-charged cowork/code unreachable,
  // throttle-avoidance stays on, and the per-profile model policy reaches the
  // worker as the single M365_MODEL_POLICY JSON.
  env.M365_BACKENDS = profile.env?.M365_BACKENDS ?? "chat";
  if (env.M365_AVOID_THROTTLING === undefined) env.M365_AVOID_THROTTLING = "1";
  if (profile.modelPolicy) env.M365_MODEL_POLICY = JSON.stringify(profile.modelPolicy);

  return env;
}

async function cmdStartLegacy(args: Args): Promise<void> {
  const targets = args._.slice(1);
  if (targets.length === 0) fail("usage: pnpm profiles start <name...|all> [--foreground]");
  const registry = readRegistry();
  const names = targets.includes("all") ? Object.keys(registry.profiles) : targets;
  if (names.length === 0) fail("no profiles configured");

  const ports = new Map<number, string>();
  for (const [name, profile] of Object.entries(registry.profiles)) {
    if (!Number.isInteger(profile.port)) fail(`profile "${name}" has no valid port`);
    const other = ports.get(profile.port);
    if (other) fail(`profiles "${other}" and "${name}" both use port ${profile.port}`);
    ports.set(profile.port, name);
  }

  if (!existsSync(BUILT_ENTRY)) {
    fail(`missing ${BUILT_ENTRY}. Run \`pnpm build\` first.`);
  }

  for (let name of names) {
    name = resolveDefaultKeyword(name, registry);
    const profile = registry.profiles[name];
    if (!profile) fail(`unknown profile "${name}"`);
    if (!Number.isInteger(profile.port)) fail(`profile "${name}" has no valid port`);

    const pidPath = pidFile(name, profile);
    const running = effectivePid(name, profile);
    if (running) {
      console.log(`${name}: already running (pid ${running})`);
      continue;
    }
    if (await healthy(profile.port)) {
      fail(`${name}: port ${profile.port} is already serving /health but its pid could not be found; stop it manually`);
    }

    const dir = dataDirOf(name, profile);
    if (!hasSecrets(dir)) {
      console.warn(`${name}: warning — no ${join(dir, "secrets.json")}; auth will fail unless the MSAL cache is warm`);
    }

    const env = startEnv(name, profile);
    const out = logFile(name, profile);

    if (boolFlag(args, "foreground")) {
      const child = spawn(process.execPath, ["--env-file-if-exists=.env", PROXY_ENTRY], {
        cwd: ROOT,
        env,
        stdio: "inherit",
      });
      writeFileSync(pidPath, String(child.pid));
      const code = await new Promise<number | null>((resolveExit) => child.on("exit", resolveExit));
      try {
        rmSync(pidPath, { force: true });
      } catch {
        /* best effort */
      }
      process.exitCode = code ?? 0;
      continue;
    }

    const fd = openSync(out, "a");
    const child = spawn(process.execPath, ["--env-file-if-exists=.env", PROXY_ENTRY], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    child.unref();
    writeFileSync(pidPath, String(child.pid));
    console.log(
      `${name}: started pid ${child.pid} on port ${profile.port}\n  log   ${debugLogFile(name, profile)}\n  stdout ${out}`,
    );
  }
}

async function cmdStartManaged(args: Args, registry: ProfileRegistry): Promise<void> {
  const targets = args._.slice(1);
  if (targets.length === 0) fail("usage: pnpm profiles start <name...|gateway|all> [--foreground]");
  const includeGateway = targets.includes("all") || targets.includes("gateway") || targets.some((t) => t !== "gateway");
  const names = targets.includes("all")
    ? Object.keys(registry.profiles)
    : targets.filter((t) => t !== "gateway");
  if (names.length === 0 && !includeGateway) fail("no profiles configured");
  if (!existsSync(BUILT_ENTRY)) fail(`missing ${BUILT_ENTRY}. Run \`pnpm build\` first.`);

  let specs: ManagedProcessSpec[];
  try {
    specs = buildManagedProcessSpecs(registry, registryPath(), names, includeGateway);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const pending = specs.filter((spec) => {
    const pid = spec.role === "gateway"
      ? effectiveGatewayPid(spec.port, spec.pidPath)
      : effectivePid(spec.name, registry.profiles[spec.name]!);
    if (alive(pid)) {
      console.log(`${spec.name}: already running (pid ${pid})`);
      return false;
    }
    return true;
  });
  for (const spec of pending) {
    if (await healthy(spec.port)) fail(`${spec.name}: port ${spec.port} is already serving /health but its pid could not be found; stop it manually`);
  }

  const result = await startProcessSpecs(pending, { foreground: boolFlag(args, "foreground") });
  for (const started of result.started) {
    const spec = pending.find((candidate) => candidate.name === started.name)!;
    if (boolFlag(args, "foreground")) {
      console.log(`${started.name}: ready pid ${started.pid} on port ${started.port}`);
    } else {
      console.log(`${started.name}: started pid ${started.pid} on port ${started.port}\n  log ${spec.logPath}`);
    }
  }
  for (const failure of result.failures) console.error(`${failure}`);
  if (result.failures.length) process.exitCode = 1;
  if (boolFlag(args, "foreground") && result.started.length) await awaitForegroundProcesses(result.started);
}

async function cmdStart(args: Args): Promise<void> {
  const registry = readRegistry();
  if (registry.routing) {
    await cmdStartManaged(args, registry);
    return;
  }
  await cmdStartLegacy(args);
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

async function cmdStopLegacy(args: Args): Promise<void> {
  const targets = args._.slice(1);
  if (targets.length === 0) fail("usage: pnpm profiles stop <name...|all>");
  const registry = readRegistry();
  const names = targets.includes("all") ? Object.keys(registry.profiles) : targets;
  for (let name of names) {
    name = resolveDefaultKeyword(name, registry);
    const profile = registry.profiles[name];
    if (!profile) fail(`unknown profile "${name}"`);
    const pidPath = pidFile(name, profile);
    const pid = effectivePid(name, profile);
    if (!alive(pid)) {
      console.log(`${name}: not running`);
      try {
        rmSync(pidPath, { force: true });
      } catch {
        /* best effort */
      }
      continue;
    }
    process.kill(pid!, "SIGTERM");
    if (await waitForExit(pid!, 8000)) {
      console.log(`${name}: stopped (pid ${pid})`);
    } else {
      // A proxy with an in-flight stream or a throttle wait may ignore
      // SIGTERM's graceful shutdown; force it rather than leave a zombie on
      // the port.
      console.warn(`${name}: pid ${pid} did not exit within 8s — sending SIGKILL`);
      try {
        process.kill(pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
      await waitForExit(pid!, 2000);
    }
    try {
      rmSync(pidPath, { force: true });
    } catch {
      /* best effort */
    }
  }
}

async function cmdStop(args: Args): Promise<void> {
  const targets = args._.slice(1);
  if (targets.length === 0) fail("usage: pnpm profiles stop <name...|gateway|all>");
  const registry = readRegistry();
  if (!registry.routing) {
    await cmdStopLegacy(args);
    return;
  }

  const names = targets.includes("all")
    ? Object.keys(registry.profiles)
    : targets.filter((t) => t !== "gateway").map((t) => resolveDefaultKeyword(t, registry));
  const entries: Array<{ name: string; port: number; pidPath: string }> = [];
  for (const name of names) {
    const profile = registry.profiles[name];
    if (!profile) fail(`unknown profile "${name}"`);
    entries.push({ name, port: profile.port, pidPath: pidFile(name, profile) });
  }
  if (targets.includes("all") || targets.includes("gateway")) {
    entries.push({
      name: "gateway",
      port: registry.routing.port,
      pidPath: join(GATEWAY_DATA_DIR, "gateway.pid"),
    });
  }

  // Startup is workers first, gateway last; stop in the reverse order.
  for (const entry of entries.reverse()) {
    const profile = registry.profiles[entry.name];
    const pid = entry.name === "gateway"
      ? effectiveGatewayPid(entry.port, entry.pidPath)
      : profile ? effectivePid(entry.name, profile) : undefined;
    if (!alive(pid)) {
      rmSync(entry.pidPath, { force: true });
      console.log(`${entry.name}: not running`);
      continue;
    }
    // Nitro can drain HTTP connections for 30 seconds before exiting. The
    // gateway must reach its exit handler to release the ownership lock.
    const shutdownTimeout = Number.parseInt(buildGatewayEnv(
      registryPath(), registry.routing.port, registry.routing.mode, GATEWAY_DATA_DIR,
    ).NITRO_SHUTDOWN_TIMEOUT ?? "", 10) || 30_000;
    await stopPid(pid!, entry.pidPath, entry.name === "gateway" ? shutdownTimeout + 5_000 : undefined);
    console.log(`${entry.name}: stopped (pid ${pid})`);
  }
}

async function cmdStatus(): Promise<void> {
  const registry = readRegistry();
  if (registry.routing) {
    const gatewayPid = effectiveGatewayPid(registry.routing.port);
    const up = await healthy(registry.routing.port);
    console.log(`gateway: ${up ? "up" : "down"} on :${registry.routing.port}${gatewayPid ? ` (pid ${gatewayPid})` : ""}`);
  }
  const names = Object.keys(registry.profiles);
  if (names.length === 0) {
    console.log("No profiles.");
    return;
  }
  for (let name of names) {
    name = resolveDefaultKeyword(name, registry);
    const profile = registry.profiles[name];
    const pid = effectivePid(name, profile);
    const up = await healthy(profile.port);
    const state = pid ? `pid ${pid}` : "no process";
    console.log(`${name}: ${up ? "up" : "down"} on :${profile.port} (${state})`);
    if (!up && pid) console.log(`  process is alive but /health is not answering — check ${logFile(name, profile)}`);
  }
}

async function cmdUsage(targets: string[]): Promise<void> {
  const registry = readRegistry();
  const registryFile = resolve(registryPath());
  const requested = targets.length === 0 || targets.includes("all") ? Object.keys(registry.profiles) : targets;
  const names = [...new Set(requested.map((name) => resolveDefaultKeyword(name, registry)))];
  for (const name of names) {
    if (!Object.hasOwn(registry.profiles, name)) fail(`unknown profile "${name}"`);
  }
  if (!names.length) {
    console.log("No profiles.");
    process.exitCode = 1;
    return;
  }

  // The reader loads built core and the Chathub probe; other profile commands don't need them.
  const { formatProfileUsage } = await import("./metering.mjs");
  let hasMap = false;
  for (const [index, name] of names.entries()) {
    if (index > 0) console.log();
    try {
      const child = spawnSync(process.execPath, [join(ROOT, "scripts/metering.mjs"), "--json"], {
        cwd: ROOT,
        // These settings are read at import time. Keep logs out of the JSON stream.
        env: { ...buildWorkerEnv(name, registry.profiles[name]!, registryFile), M365_LOG_STDOUT: "", NO_COLOR: "1", FORCE_COLOR: "0" },
        encoding: "utf8",
      });
      if (child.error) throw child.error;
      if (!child.stdout?.trim()) {
        throw new Error(child.stderr?.trim() || `metering reader exited with ${child.signal ?? child.status}`);
      }
      const usage: UsageSnapshot = JSON.parse(child.stdout);
      console.log(stripVTControlCharacters(formatProfileUsage(name, usage)));
      if (usage.metering) hasMap = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`${name}: Turn failed: ${stripVTControlCharacters(message).replace(/\s+/g, " ").trim()}`);
    }
  }
  if (!hasMap) process.exitCode = 1;
}

async function modelsFor(name: string, profile: ProfileConfig): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${profile.port}/v1/models`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const payload = (await res.json()) as { data?: Array<{ id: string }> };
  // The route advertises bare IDs plus every profile's namespaced copies; only
  // the bare ones are this profile's own model list.
  const ids = (payload.data ?? []).map((m) => m.id).filter((id) => !id.includes("/"));
  return ids;
}

function piAgentDir(): string {
  const configured = process.env.M365_PI_AGENT_DIR?.trim();
  if (configured) return resolve(configured);
  const codingAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (codingAgentDir) return resolve(codingAgentDir);
  const home = process.env.HOME?.trim() || homedir();
  return join(home, ".pi", "agent");
}

function validateGatewayDiscoveryModels(ids: string[], registry: ProfileRegistry): string[] {
  const profiles = new Set(Object.keys(registry.profiles));
  return [...new Set(ids.filter((id) => {
    const slash = id.indexOf("/");
    return slash === -1 || profiles.has(id.slice(0, slash));
  }))];
}

async function gatewayModels(registry: ProfileRegistry): Promise<{ baseUrl: string; ids: string[] }> {
  const port = registry.routing?.port;
  if (!port) throw new Error("managed gateway routing.port is not configured");
  const baseUrl = `http://localhost:${port}/v1`;
  const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`gateway model discovery returned ${response.status} ${response.statusText}`);
  const payload = await response.json() as { data?: Array<{ id?: unknown }> };
  const discovered = (payload.data ?? []).flatMap((model) =>
    typeof model.id === "string" ? [model.id] : [],
  );
  const validated = validateGatewayDiscoveryModels(discovered, registry);
  // In auto mode bare model IDs drive sticky auto-placement; the namespaced
  // `<profile>/<model>` IDs are redundant there and only clutter the harness
  // picker. Fixed mode has no bare IDs, so it keeps the namespaced ones.
  const mode = resolveProfileRoutingMode(process.env.M365_ROUTING_MODE, registry.routing?.mode);
  const ids = mode === "auto" ? validated.filter((id) => !id.includes("/")) : validated;
  if (ids.length === 0) throw new Error("gateway returned no usable models");
  return { baseUrl, ids };
}

function writePiModels(agentDir: string, baseUrl: string, ids: string[]): void {
  const models = ids.map((id) => ({ id, name: id }));
  const target = join(agentDir, "models.json");
  mkdirSync(agentDir, { recursive: true });
  const existing = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};
  const providers = existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers)
    ? existing.providers
    : {};
  writeFileSync(target, `${JSON.stringify({
    ...existing,
    providers: {
      ...providers,
      m365: {
        api: "openai-completions",
        apiKey: "not-needed",
        baseUrl,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: false,
        },
        models,
      },
    },
  }, null, 2)}\n`);
}

async function cmdSyncPi(registry: ProfileRegistry): Promise<void> {
  const discovery = await gatewayModels(registry);
  const agentDir = piAgentDir();
  writePiModels(agentDir, discovery.baseUrl, discovery.ids);
  console.log(`wrote ${discovery.ids.length} gateway model(s) to ${join(agentDir, "models.json")}`);
}

async function cmdSync(args: Args): Promise<void> {
  const registry = readRegistry();
  if (registry.routing) {
    try {
      await cmdSyncPi(registry);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (boolFlag(args, "pi-only")) fail("Pi gateway sync requires managed routing configuration");
  const states = await profileStates(registry);
  const only = flagAll(args, "profile");
  const selected = only.length
    ? states.filter((state) => only.includes(state.name))
    : states;

  for (const name of only) {
    if (!registry.profiles[name]) {
      console.warn(`skipping unknown profile "${name}"`);
    }
  }

  const runningProfileNames = new Set(
    states.filter((state) => state.running).map((state) => state.name),
  );
  const configuredProfileNames = new Set(states.map((state) => state.name));
  const byProfile = new Map<string, { port: number; models: string[] }>();
  const aliases: Record<string, { alias: string; proxy: string; profile: string }> = {};
  let totalModels = 0;

  for (const state of selected) {
    const { name, profile } = state;
    if (!state.running) {
      console.log(`${name}: stopped — removing synced provider if present`);
      continue;
    }

    try {
      const models = (await modelsFor(name, profile)).sort();
      const proxy = `http://localhost:${profile.port}`;
      for (const model of models) {
        aliases[`${name}/${model}`] = { alias: model, proxy, profile: name };
      }
      byProfile.set(name, { port: profile.port, models });
      totalModels += models.length;
      console.log(`${name}: ${models.length} models (:${profile.port})`);
    } catch (err: any) {
      console.warn(
        `${name}: running but model discovery failed (${err.message}); preserving its existing provider`,
      );
    }
  }

  if (runningProfileNames.size === 0) {
    console.warn("no running profiles; removing stopped proxy providers");
  }

  // Host prefix for each profile's own URL (default: localhost). --gateway
  // may still override it, e.g. --gateway http://192.168.1.5 for a remote
  // host; any port/path on it is ignored since each profile has its own port.
  const host = hostFromGateway(flag(args, "gateway"));

  // pi: a dedicated provider per profile, each pointed straight at that
  // profile's own port. No shared gateway, no namespaced model IDs, nothing
  // to forward. Fully regenerated from the registry every sync.
  const piModels = {
    providers: Object.fromEntries(
      [...byProfile].map(([name, { port, models }]) => [
        `m365-${name}`,
        {
          api: "openai-completions",
          apiKey: "not-needed",
          baseUrl: `${host}:${port}/v1`,
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: false,
            supportsUsageInStreaming: false,
          },
          models: models.map((model) => ({ id: model, name: `${name}: ${model}` })),
        },
      ]),
    ),
  };
  mkdirSync(join(ROOT, ".pi-local/.pi/agent"), { recursive: true });
  writeFileSync(join(ROOT, ".pi-local/.pi/agent/models.json"), `${JSON.stringify(piModels, null, 2)}\n`);

  writeFileSync(join(ROOT, ".m365-model-aliases.json"), `${JSON.stringify(aliases, null, 2)}\n`);

  console.log("");
  console.log(`wrote ${totalModels} models across ${byProfile.size} provider(s) to .pi-local/.pi/agent/models.json`);
  console.log(`wrote .m365-model-aliases.json`);
  for (const [name, { port, models }] of byProfile) {
    if (models[0]) console.log(`  m365-${name} -> ${host}:${port}/v1 (e.g. ${models[0]})`);
  }

  syncOmp(byProfile, host, runningProfileNames, configuredProfileNames);
  syncOpencode(byProfile, host, runningProfileNames, configuredProfileNames);
}

/** Host prefix (protocol + hostname, no port/path) used to build each
 *  profile's own per-port URL. Defaults to localhost; --gateway may override
 *  it with a remote host. Any port/path on the passed value is ignored —
 *  each profile supplies its own port. */
function hostFromGateway(explicit?: string): string {
  if (!explicit) return "http://localhost";
  try {
    const u = new URL(explicit);
    return `${u.protocol}//${u.hostname}`;
  } catch {
    return explicit.replace(/\/$/, "");
  }
}

/** One entry shared by the OMP and opencode catalogs: both read a hint for
 *  whether a model is a reasoning model, keyed off the same name patterns
 *  `sync-omp-models.mjs` used to use standalone. */
function isReasoningModel(model: string): boolean {
  return model.includes("think-deeper") || model.includes("sol") || model === "auto" || model === "m365-copilot";
}

/** `~/.omp/agent/models.yml` — one provider per profile (`m365-<profile>`),
 *  each pointed at that profile's own port. Only the profiles synced THIS run
 *  are touched; every other provider key (another profile's, or an unrelated
 *  provider entirely) is left exactly as it was. Supersedes the standalone
 *  sync-omp-models.mjs. */
function syncOmp(
  byProfile: Map<string, { port: number; models: string[] }>,
  host: string,
  runningProfileNames: Set<string>,
  configuredProfileNames: Set<string>,
): void {
  const modelsFile = join(homedir(), ".omp", "agent", "models.yml");
  const existing = existsSync(modelsFile) ? (YAML.parse(readFileSync(modelsFile, "utf8")) ?? {}) : {};
  existing.providers ??= {};

  // Remove only stale providers owned by this proxy. Preserve every unrelated
  // OMP provider configured by the user.
  for (const key of Object.keys(existing.providers)) {
    if (!key.startsWith("m365-")) continue;
    const name = key.slice("m365-".length);
    if (!configuredProfileNames.has(name) || !runningProfileNames.has(name)) {
      delete existing.providers[key];
    }
  }

  for (const [name, { port, models }] of byProfile) {
    existing.providers[`m365-${name}`] = {
      baseUrl: `${host}:${port}/v1`,
      api: "openai-completions",
      apiKey: "dummy",
      models: models.map((model) => ({
        id: model,
        input: ["text", "image"],
        reasoning: isReasoningModel(model),
        thinkingLevelMap: { xhigh: "xhigh" },
      })),
    };
  }

  mkdirSync(dirname(modelsFile), { recursive: true });
  writeFileSync(modelsFile, YAML.stringify(existing));
  console.log(`wrote ${byProfile.size} provider(s) to ${modelsFile}`);
}

/** `~/.config/opencode/opencode.json` — one provider per profile
 *  (`m365-<profile>`), each pointed at that profile's own port. Only the
 *  profiles synced THIS run have their provider entry touched; every other
 *  provider key (antigravity, gemini-web, another profile's m365-*, ...) and
 *  any hand-set per-model fields (tool_call, limit) on an id that already
 *  existed are left untouched. A `.backup-<timestamp>` is written first,
 *  matching this file's existing manual-edit convention. */
function syncOpencode(
  byProfile: Map<string, { port: number; models: string[] }>,
  host: string,
  runningProfileNames: Set<string>,
  configuredProfileNames: Set<string>,
): void {
  const configFile = join(homedir(), ".config", "opencode", "opencode.json");
  if (!existsSync(configFile)) {
    console.warn(`skipped opencode sync: ${configFile} not found`);
    return;
  }

  const raw = readFileSync(configFile, "utf8");
  const config = JSON.parse(raw);
  config.provider ??= {};

  // Remove only stale providers owned by this proxy. Preserve every unrelated
  // OpenCode provider configured by the user.
  for (const key of Object.keys(config.provider)) {
    if (!key.startsWith("m365-")) continue;
    const name = key.slice("m365-".length);
    if (!configuredProfileNames.has(name) || !runningProfileNames.has(name)) {
      delete config.provider[key];
    }
  }

  for (const [name, { port, models }] of byProfile) {
    const key = `m365-${name}`;
    const prior = config.provider[key]?.models ?? {};

    const modelEntries: Record<string, unknown> = {};
    for (const model of models) {
      // Keep any hand-tuned fields (tool_call, limit, name) for an id that
      // already existed; only add bare defaults for a genuinely new one.
      modelEntries[model] = prior[model] ?? {
        name: `${name}: ${model}`,
        tool_call: true,
        limit: { context: 1_000_000, output: 1_000_000 },
      };
    }

    config.provider[key] = {
      ...config.provider[key],
      name: config.provider[key]?.name ?? `Microsoft 365 Copilot (${name})`,
      npm: config.provider[key]?.npm ?? "@ai-sdk/openai-compatible",
      options: { ...config.provider[key]?.options, apiKey: "dummy", baseURL: `${host}:${port}/v1` },
      models: modelEntries,
    };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(`${configFile}.backup-${stamp}`, raw);
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`wrote ${byProfile.size} provider(s) to ${configFile} (backup: opencode.json.backup-${stamp})`);
}

function cmdEnv(args: Args): void {
  let name = args._[1];
  if (!name) fail("usage: pnpm profiles env <name>");
  const registry = readRegistry();
  name = resolveDefaultKeyword(name, registry);
  const profile = registry.profiles[name];
  if (!profile) fail(`unknown profile "${name}"`);
  const env = startEnv(name, profile);
  const keys = [
    "PORT",
    "NITRO_PORT",
    "M365_PROFILE",
    "M365_LOG_FILE",
    "M365_FRAME_DIR",
    "M365_SECRETS_FILE",
    "M365_CACHE_FILE",
    "M365_BROWSER_PROFILE",
  ];
  for (const key of keys) console.log(`export ${key}=${JSON.stringify(env[key])}`);
  for (const [key, value] of Object.entries(profile.env ?? {})) {
    console.log(`export ${key}=${JSON.stringify(value)}`);
  }
  if (!profile.env?.M365_AGENT_ID) console.log("unset M365_AGENT_ID");
}

function usage(): void {
  console.log(`Usage: pnpm profiles <command> [args]

Commands:
  list                          Show profiles, ports, liveness and credentials.
  add <name> [options]          Register a profile.
      --port N                  Port for its proxy (default: next free after 4141/4142).
      --agent T_...             Copilot Studio agent id (omit for auto-provisioned).
      --secrets PATH            Copy credentials into the profile's data dir.
      --email / --password      Write credentials inline (with optional --mfa-secret).
      --data-dir PATH           Credentials/cache/log dir (default: .m365-profiles/<name>).
      --framing VARIANT         M365_FRAMING_VARIANT for this profile.
  rm <name> [--purge]           Unregister (and optionally delete credentials/logs).
  start <name|gateway|all> [--foreground] Start worker(s), gateway, or both.
  stop <name|gateway|all>       Stop managed worker(s) and/or gateway.
  status                        Health check every profile.
  usage [name...|all]           Show premium-turn allowances and UTC reset times (default: all profiles).
  sync [--pi-only] [--gateway URL] [--profile name]  Managed: sync Pi through gateway; legacy: sync all harnesses.
  env <name>                    Print the environment the launcher uses.

Model IDs are namespaced per profile: ato/gpt-6.1-sol, h2564/gpt-6.1-sol.
Any proxy port forwards to the profile that owns the prefix, so one base URL
serves every account.`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  switch (command) {
    case "list":
    case "ls":
      await cmdList();
      break;
    case "add":
      cmdAdd(args);
      break;
    case "rm":
    case "remove":
      cmdRm(args);
      break;
    case "start":
      await cmdStart(args);
      break;
    case "stop":
      await cmdStop(args);
      break;
    case "status":
      await cmdStatus();
      break;
    case "usage":
      if (boolFlag(args, "help")) usage();
      else await cmdUsage(args._.slice(1));
      break;
    case "sync":
      await cmdSync(args);
      break;
    case "env":
      cmdEnv(args);
      break;
    case undefined:
    case "help":
    case "--help":
      usage();
      break;
    default:
      fail(`unknown command "${command}". Run \`pnpm profiles help\`.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
