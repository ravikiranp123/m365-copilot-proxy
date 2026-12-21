import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  CsvUserPoolStore,
  ACCOUNT_PRIVATE_ENV,
  SENSITIVE_ENV_NAME,
  allocateWorkerPort,
  buildManagedWorkerEnv,
  deriveProfileName,
  loadProfileRegistry,
  loadRawProfileRegistry,
  managedBaseEnvFrom,
  profileDataDirOf,
  profileLogFile,
  profilePidFile,
  profilesFilePath,
  scanExistingProfileEmails,
  writeProfileRegistryAtomic,
  writeProfileSecretsFile,
  type CsvPoolEntry,
  type ProfileConfig,
  type ProfileRegistry,
} from "@m365-copilot/proxy-lib";
import { createLogger } from "@m365-copilot/core";
import { ManagedWorkerReadinessClient, type ManagedWorkerReadiness } from "./managed-readiness.js";

const log = createLogger("user-pool");

const DEFAULT_MAX_WORKERS = 25;
const DEFAULT_LOW_WATERMARK = 10;
const DEFAULT_BOOT_TIMEOUT_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_ROW_ATTEMPTS = 3;

export interface UserPoolConfig {
  enabled: boolean;
  csvPath?: string;
  sharedPassword?: string;
  stateFile?: string;
  profilesFile?: string;
  templateProfile?: string;
  maxWorkers: number;
  lowWatermark: number;
  bootTimeoutMs: number;
  defaultScenario: string;
  defaultLicenseType: string;
  defaultTransport: string;
}

export function loadUserPoolConfig(env: NodeJS.ProcessEnv = process.env): UserPoolConfig {
  const csvPath = env.M365_USER_POOL_CSV?.trim() || undefined;
  let sharedPassword = env.M365_USER_POOL_PASSWORD?.trim() || undefined;
  const passFile = env.M365_USER_POOL_PASS_FILE?.trim() || env.M365_USER_POOL_PASSWORD_FILE?.trim();
  if (!sharedPassword && passFile && existsSync(passFile)) {
    sharedPassword = readFileSync(passFile, "utf8").trim() || undefined;
  }
  const num = (v: string | undefined, fallback: number, min = 0) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
  };
  return {
    enabled: Boolean(csvPath),
    csvPath,
    sharedPassword,
    stateFile: env.M365_USER_POOL_STATE_FILE?.trim() || undefined,
    profilesFile: env.M365_PROFILES_FILE?.trim() || undefined,
    templateProfile: env.M365_USER_POOL_PROFILE_TEMPLATE?.trim() || undefined,
    maxWorkers: num(env.M365_USER_POOL_MAX_WORKERS, DEFAULT_MAX_WORKERS, 1),
    lowWatermark: num(env.M365_USER_POOL_LOW_WATERMARK, DEFAULT_LOW_WATERMARK, 0),
    bootTimeoutMs: num(env.M365_USER_POOL_BOOT_TIMEOUT_MS, DEFAULT_BOOT_TIMEOUT_MS, 100),
    defaultScenario: env.M365_USER_POOL_DEFAULT_SCENARIO?.trim() || "OfficeWebIncludedCopilot",
    defaultLicenseType: env.M365_USER_POOL_DEFAULT_LICENSE_TYPE?.trim() || "Starter",
    defaultTransport: env.M365_USER_POOL_DEFAULT_TRANSPORT?.trim() || "streamhub",
  };
}

function defaultProxyEntry(): string {
  const argvEntry = process.argv[1];
  if (argvEntry && existsSync(argvEntry) && /(?:m365-proxy\.mjs|server\/index\.mjs)$/.test(argvEntry)) {
    return argvEntry;
  }
  for (const rel of ["packages/proxy/.output/server/index.mjs", "packages/proxy/bin/m365-proxy.mjs"]) {
    const candidate = resolve(process.cwd(), rel);
    if (existsSync(candidate)) return candidate;
  }
  return resolve(process.cwd(), "packages/proxy/bin/m365-proxy.mjs");
}

function resolveEnvPath(path: string): string {
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

export interface ProvisionedWorker {
  profile: string;
  port: number;
  email: string;
}

export interface ManagedUserPoolDeps {
  readiness: ManagedWorkerReadinessClient;
  onRegistryUpdated?: () => void;
  spawnWorker?: (spec: {
    name: string;
    profile: ProfileConfig;
    env: Record<string, string>;
    entry: string;
  }) => Promise<{ pid: number; stop: () => Promise<void>; exited: Promise<number | string | null> }>;
  entry?: string;
  env?: () => NodeJS.ProcessEnv;
  now?: () => number;
}

async function defaultSpawnWorker(spec: {
  name: string;
  profile: ProfileConfig;
  env: Record<string, string>;
  entry: string;
}): Promise<{ pid: number; stop: () => Promise<void>; exited: Promise<number | string | null> }> {
  const pidPath = profilePidFile(spec.name, spec.profile);
  const logPath = profileLogFile(spec.name, spec.profile);
  mkdirSync(dirname(pidPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });

  const pidFd = openSync(pidPath, "w", 0o600);
  fchmodSync(pidFd, 0o600);
  closeSync(pidFd);

  const logFd = openSync(logPath, "a", 0o600);
  fchmodSync(logFd, 0o600);

  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [spec.entry], {
      cwd: process.cwd(),
      env: spec.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    closeSync(logFd);
  }

  const exited = once(child, "exit").then(
    ([code, signal]) => code ?? signal ?? 1,
    () => child.exitCode ?? child.signalCode ?? 1,
  );
  if (!child.pid) {
    rmSync(pidPath, { force: true });
    throw new Error(`worker ${spec.name} failed to spawn (code ${await exited})`);
  }
  const pid = child.pid;
  writeFileSync(pidPath, `${pid}\n`, { mode: 0o600 });
  child.unref();

  return {
    pid,
    exited,
    stop: async () => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        rmSync(pidPath, { force: true });
        return;
      }
      await Promise.race([
        exited,
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ]);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already exited */
      }
      rmSync(pidPath, { force: true });
    },
  };
}

/**
 * Dynamically adds and starts profiles from a CSV pool when existing profiles
 * are running low on turn budget (`warmup`) or all active profiles are
 * exhausted/full (`exhausted`).
 */
export class ManagedUserPoolProvisioner {
  private inflight: Promise<ProvisionedWorker | null> | null = null;
  private cooldownUntil = 0;
  private store: CsvUserPoolStore | undefined;

  constructor(private readonly deps: ManagedUserPoolDeps) {}

  get enabled(): boolean {
    return loadUserPoolConfig(this.currentEnv()).enabled;
  }

  get lowWatermark(): number {
    return loadUserPoolConfig(this.currentEnv()).lowWatermark;
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.deps.env ? this.deps.env() : process.env;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  async ensureCapacity(options: {
    reason: "exhausted" | "warmup";
    signal?: AbortSignal;
  }): Promise<ProvisionedWorker | null> {
    const cfg = loadUserPoolConfig(this.currentEnv());
    if (!cfg.enabled || !cfg.csvPath) return null;

    if (this.inflight) {
      if (options.reason === "warmup") return null;
      return awaitWithSignal(this.inflight, options.signal);
    }
    if (this.now() < this.cooldownUntil) return null;

    const run = this.provisionNext(cfg).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    if (options.reason === "warmup") {
      void run.catch(() => {});
      return null;
    }
    return awaitWithSignal(run, options.signal);
  }

  private async provisionNext(cfg: UserPoolConfig): Promise<ProvisionedWorker | null> {
    const env = this.currentEnv();
    const registryPath = profilesFilePath(cfg.profilesFile);
    let registry: ProfileRegistry;
    try {
      registry = loadProfileRegistry(registryPath);
    } catch (err) {
      log.info(`Cannot read profile registry at ${registryPath}: ${err instanceof Error ? err.message : String(err)}`);
      this.cooldownUntil = this.now() + DEFAULT_COOLDOWN_MS;
      return null;
    }

    const templateName = cfg.templateProfile ?? registry.defaultProfile;
    const template = templateName ? registry.profiles[templateName] : undefined;
    if (templateName && !template) {
      throw new Error(`CSV user pool template profile "${templateName}" is not configured`);
    }
    const privateKeys = new Set<string>(ACCOUNT_PRIVATE_ENV);
    privateKeys.delete("M365_AGENT_ID");
    privateKeys.delete("M365_TRANSPORT");
    for (const key of ["M365_BUDGET_LOGS", "M365_LOG_FILE", "M365_FRAME_DIR", "M365_MODEL_POLICY"]) privateKeys.add(key);
    const templateEnv = Object.fromEntries(Object.entries(template?.env ?? {}).filter(([key]) =>
      !privateKeys.has(key) && !SENSITIVE_ENV_NAME.test(key)));

    if (Object.keys(registry.profiles).length >= cfg.maxWorkers) {
      log.info(`CSV user pool hit M365_USER_POOL_MAX_WORKERS (${cfg.maxWorkers}) — waiting for existing workers to recharge`);
      this.cooldownUntil = this.now() + DEFAULT_COOLDOWN_MS;
      return null;
    }

    const csvAbs = resolveEnvPath(cfg.csvPath!);
    if (!this.store || this.store.csvPath !== resolve(csvAbs)) {
      this.store = new CsvUserPoolStore(csvAbs, cfg.stateFile);
    }

    const existingEmails = scanExistingProfileEmails(registry, profileDataDirOf);

    for (let attempt = 0; attempt < MAX_ROW_ATTEMPTS; attempt++) {
      registry = loadProfileRegistry(registryPath);
      if (Object.keys(registry.profiles).length >= cfg.maxWorkers) return null;

      let entry: CsvPoolEntry | null;
      try {
        entry = this.store.pullNext({
          sharedPassword: cfg.sharedPassword,
          skipEmails: existingEmails,
        });
      } catch (err) {
        log.info(`CSV pool read failed: ${err instanceof Error ? err.message : String(err)}`);
        this.cooldownUntil = this.now() + DEFAULT_COOLDOWN_MS;
        return null;
      }
      if (!entry) {
        log.info("CSV user pool exhausted — no remaining unused accounts");
        this.cooldownUntil = this.now() + DEFAULT_COOLDOWN_MS;
        return null;
      }

      const profileName = deriveProfileName(entry.email, entry.name, Object.keys(registry.profiles));
      const port = await allocateWorkerPort(registry);
      const hasRoutes = Boolean(template?.modelPolicy?.routes && Object.keys(template.modelPolicy.routes).length);
      const profileConfig: ProfileConfig = {
        port,
        ...(template?.modelPolicy ? { modelPolicy: structuredClone(template.modelPolicy) } : {}),
        ...(template?.observe ? { observe: { ...template.observe } } : {}),
        env: {
          ...templateEnv,
          ...(!hasRoutes ? {
            M365_SCENARIO: entry.scenario || templateEnv.M365_SCENARIO || cfg.defaultScenario,
            M365_LICENSE_TYPE: entry.licenseType || templateEnv.M365_LICENSE_TYPE || cfg.defaultLicenseType,
            M365_TRANSPORT: entry.transport || templateEnv.M365_TRANSPORT || cfg.defaultTransport,
          } : {}),
        },
      };

      const dataDir = profileDataDirOf(profileName, profileConfig);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeProfileSecretsFile(join(dataDir, "secrets.json"), entry);

      // Persist onto the raw (un-merged) registry so the shared `defaults` block
      // and the other accounts' compact entries are preserved; `registry` above
      // is the resolved form used only for templating and allocation.
      const writeBase = loadRawProfileRegistry(registryPath);
      const updatedRegistry: ProfileRegistry = {
        ...writeBase,
        profiles: { ...writeBase.profiles, [profileName]: profileConfig },
      };
      writeProfileRegistryAtomic(registryPath, updatedRegistry);

      const baseEnv = managedBaseEnvFrom({}, env, false);
      const workerEnv = buildManagedWorkerEnv(profileName, profileConfig, resolve(registryPath), baseEnv);
      const spawner = this.deps.spawnWorker ?? defaultSpawnWorker;
      const entryScript = this.deps.entry ?? defaultProxyEntry();

      log.info(`Provisioning CSV user pool profile ${profileName} (${entry.email}) on :${port}`);
      let spawned: Awaited<ReturnType<NonNullable<ManagedUserPoolDeps["spawnWorker"]>>> | undefined;
      try {
        spawned = await spawner({ name: profileName, profile: profileConfig, env: workerEnv, entry: entryScript });
        const readiness = await this.waitForWorkerReady(profileName, port, cfg.bootTimeoutMs, spawned.exited);
        if (readiness.status !== "ready") {
          throw new Error(`worker ${profileName} readiness=${readiness.status}`);
        }
        this.store.markProvisioned(entry.email, profileName);
        this.deps.onRegistryUpdated?.();
        log.info(`Provisioned CSV worker ${profileName} on :${port} (total profiles=${Object.keys(updatedRegistry.profiles).length})`);
        return { profile: profileName, port, email: entry.email };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.info(`Failed provisioning ${profileName} (${entry.email}): ${message}`);
        if (spawned) {
          await spawned.stop().catch(() => {});
        }
        this.store.markFailed(entry.email, message);
        writeProfileRegistryAtomic(registryPath, { ...registry, profiles: previousProfiles });
        existingEmails.add(entry.email);
      }
    }

    this.cooldownUntil = this.now() + DEFAULT_COOLDOWN_MS;
    return null;
  }

  private async waitForWorkerReady(
    profile: string,
    port: number,
    timeoutMs: number,
    exited: Promise<number | string | null>,
  ): Promise<ManagedWorkerReadiness> {
    const deadline = this.now() + timeoutMs;
    let exitedResult: { exited: true; code: number | string | null } | undefined;
    void exited.then((code) => { exitedResult = { exited: true, code }; });

    while (this.now() < deadline) {
      if (exitedResult) {
        throw new Error(`process exited early (code ${exitedResult.code})`);
      }
      const readiness = await this.deps.readiness.refresh({ profile, port });
      if (readiness.status === "ready" && readiness.authReady) {
        return readiness;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`did not become ready within ${timeoutMs}ms`);
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null as unknown as T);
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => resolvePromise(null as unknown as T);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolvePromise(v); },
      (e) => { signal.removeEventListener("abort", onAbort); rejectPromise(e); },
    );
  });
}
