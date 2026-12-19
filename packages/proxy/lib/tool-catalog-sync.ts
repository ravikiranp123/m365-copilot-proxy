import { createHash } from "node:crypto";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, watch } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  buildManagedWorkerEnv, loadProfileRegistry, managedBaseEnvFrom, profileDataDirOf,
  profilesFilePath, type ProfileConfig, type ProfileRegistry,
} from "@m365-copilot/proxy-lib";
import { createLogger } from "@m365-copilot/core";

const log = createLogger("tool-catalog-sync");
const PREPARE_TIMEOUT_MS = 300_000;
const BOOT_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 5_000;

export type Tool = { type: "function"; function: { name: string; description?: string; parameters?: unknown; strict?: boolean } };
type Result = { verified: boolean; pending: string[]; error?: string };
type SavedState = {
  version: 1;
  catalogs: Record<string, Tool[]>;
  profiles: Record<string, Record<string, Result>>;
  identities?: Record<string, string>;
};
export interface CatalogSyncDeps {
  registry(): ProfileRegistry;
  domains(): Promise<string[]>;
  email(name: string, profile: ProfileConfig): string | undefined;
  prepare(name: string, port: number, tools: Tool[], catalogId: string): Promise<Result>;
  start(name: string, profile: ProfileConfig): Promise<() => Promise<void>>;
  statePath: string;
  delay(ms: number): Promise<void>;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

function catalogOf(tools: Tool[]): { id: string; tools: Tool[] } {
  const sorted = [...tools].sort((a, b) => a.function.name.localeCompare(b.function.name));
  return { id: createHash("sha256").update(canonical(sorted)).digest("hex"), tools: sorted };
}

function readState(path: string): SavedState {
  if (!existsSync(path)) return { version: 1, catalogs: {}, profiles: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as SavedState;
  if (parsed.version !== 1 || !parsed.catalogs || !parsed.profiles) throw new Error("Invalid tool catalog state");
  return parsed;
}

function persist(path: string, state: SavedState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  renameSync(temp, path);
}

function defaultEmail(name: string, profile: ProfileConfig): string | undefined {
  try {
    const secrets = JSON.parse(readFileSync(join(profileDataDirOf(name, profile), "secrets.json"), "utf8")) as { email?: unknown };
    return typeof secrets.email === "string" ? secrets.email.trim().toLowerCase() : undefined;
  } catch { return undefined; }
}

function domain(email: string | undefined): string | undefined {
  return email?.match(/^[^@\s]+@([^@\s]+)$/)?.[1]?.toLowerCase();
}

function eligible(registry: ProfileRegistry, email: CatalogSyncDeps["email"], domains: string[]): Array<[string, ProfileConfig]> {
  const defaultName = registry.defaultProfile ?? (registry.profiles.default ? "default" : undefined);
  const base = defaultName && registry.profiles[defaultName];
  if (!base || !defaultName) return [];
  const tenant = domain(email(defaultName, base));
  if (!tenant || !domains.includes(tenant)) throw new Error("Admin CLI tenant does not match the default profile");
  const agent = base.env?.M365_NATIVE_MCP_AGENT_ID ?? base.env?.M365_AGENT_ID ?? process.env.M365_NATIVE_MCP_AGENT_ID;
  if (!tenant || !agent) return [];
  return Object.entries(registry.profiles).filter(([name, profile]) =>
    domains.includes(domain(email(name, profile)) ?? "") &&
    (profile.env?.M365_NATIVE_MCP_AGENT_ID ?? profile.env?.M365_AGENT_ID ?? process.env.M365_NATIVE_MCP_AGENT_ID ?? agent) === agent);
}

let tenantDomains: Promise<string[]> | undefined;
function defaultDomains(): Promise<string[]> {
  return tenantDomains ??= new Promise((resolveDomains, reject) => {
    execFile("m365", ["request", "--url", "https://graph.microsoft.com/v1.0/organization?$select=verifiedDomains", "--output", "json"], { timeout: 30000 }, (error, stdout) => {
      if (error) { tenantDomains = undefined; reject(new Error("Cannot establish tenant eligibility through the admin CLI")); return; }
      try { const data = JSON.parse(stdout); resolveDomains(data.value.flatMap((org: { verifiedDomains: { name: string }[] }) => org.verifiedDomains.map(domain => domain.name.toLowerCase()))); } catch { reject(new Error("Invalid tenant-domain inventory")); }
    });
  });
}

async function defaultPrepare(name: string, port: number, tools: Tool[], catalogId: string): Promise<Result> {
  const response = await fetch(`http://127.0.0.1:${port}/_internal/tool-prepare`, {
    method: "POST", headers: { "content-type": "application/json", "x-m365-internal-profile": name },
    body: JSON.stringify({ tools, catalogId }), signal: AbortSignal.timeout(PREPARE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`worker ${name} returned HTTP ${response.status}`);
  const data = await response.json() as Result;
  if (typeof data.verified !== "boolean" || !Array.isArray(data.pending) || !data.pending.every(p => typeof p === "string")) {
    throw new Error(`worker ${name} returned invalid preparation status`);
  }
  return data;
}

function loadProjectDotenv(): Record<string, string> {
  const path = resolve(process.cwd(), ".env");
  if (!existsSync(path)) return {};
  const parsed = parseEnv(readFileSync(path, "utf8"));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

async function defaultStart(name: string, profile: ProfileConfig): Promise<() => Promise<void>> {
  const entry = ["packages/proxy/.output/server/index.mjs", "packages/proxy/bin/m365-proxy.mjs"]
    .map(p => resolve(process.cwd(), p)).find(existsSync);
  if (!entry) throw new Error("Managed worker entry is unavailable");
  const env = buildManagedWorkerEnv(name, profile, profilesFilePath(), managedBaseEnvFrom(loadProjectDotenv(), process.env, false));
  const child: ChildProcess = spawn(process.execPath, [entry], { cwd: process.cwd(), env, stdio: "ignore" });
  if (!child.pid) throw new Error(`Unable to start worker ${name}`);
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([new Promise<void>(done => child.once("exit", () => done())), new Promise<void>(done => setTimeout(done, 3000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  return stop;
}

/** One controller per gateway process. Durable results never imply grants without worker verification. */
export class ToolCatalogSync {
  private readonly deps: CatalogSyncDeps;
  private readonly state: SavedState;
  private readonly busy = new Map<string, number>();
  private foreground = 0;
  private running = false;
  private scheduled = false;
  private reschedule = false;
  private readonly recent = new Set<string>();
  private readonly attempts = new Map<string, number>();

  constructor(overrides: Partial<CatalogSyncDeps> = {}) {
    this.deps = {
      registry: loadProfileRegistry, domains: defaultDomains, email: defaultEmail, prepare: defaultPrepare,
      start: defaultStart, statePath: join(dirname(profilesFilePath()), "tool-catalog-state.json"),
      delay: ms => new Promise(done => setTimeout(done, ms)), ...overrides,
    };
    this.state = readState(this.deps.statePath);
    if (Object.keys(this.state.catalogs).length) this.schedule();
    if (!overrides.registry) {
      const registryFile = profilesFilePath();
      const watcher = watch(dirname(registryFile), (_event, filename) => {
        if (filename?.toString() === basename(registryFile)) this.schedule();
      });
      watcher.unref();
    }
  }

  /** Foreground traffic always wins; release only when its response stream completes. */
  enterForeground(profile?: string): () => void {
    this.foreground++;
    if (profile) this.busy.set(profile, (this.busy.get(profile) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.foreground--;
      if (profile) {
        const count = (this.busy.get(profile) ?? 1) - 1;
        if (count) this.busy.set(profile, count);
        else this.busy.delete(profile);
      }
      this.schedule();
    };
  }

  observe(tools: Tool[] | undefined): void {
    if (!tools?.length) return;
    const catalog = catalogOf(tools);
    if (this.recent.has(catalog.id)) { this.schedule(); return; }
    this.recent.add(catalog.id);
    if (!this.state.catalogs[catalog.id]) {
      this.state.catalogs[catalog.id] = catalog.tools;
      try { persist(this.deps.statePath, this.state); }
      catch (error) { log.info(`Tool catalog persistence failed: ${String(error)}`); }
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.running) { this.reschedule = true; return; }
    if (this.scheduled || this.foreground) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; void this.drain(); });
  }

  private async drain(): Promise<void> {
    if (this.running || this.foreground) return;
    this.running = true;
    try {
      const registry = this.deps.registry();
      const domains = await this.deps.domains();
      for (const [name, profile] of eligible(registry, this.deps.email, domains)) {
        const identity = `${this.deps.email(name, profile)}/${profile.env?.M365_NATIVE_MCP_AGENT_ID ?? process.env.M365_NATIVE_MCP_AGENT_ID}`;
        this.state.identities ??= {};
        if (this.state.identities[name] !== identity) {
          delete this.state.profiles[name];
          for (const key of this.attempts.keys()) if (key.startsWith(`${name}/`)) this.attempts.delete(key);
          this.state.identities[name] = identity;
        }
        for (const [id, tools] of Object.entries(this.state.catalogs)) {
          if (this.foreground) return;
          if (this.state.profiles[name]?.[id]?.verified) continue;
          const attemptKey = `${name}/${id}`;
          if ((this.attempts.get(attemptKey) ?? 0) >= 3) continue;
          if (this.busy.has(name)) continue;
          let stop: (() => Promise<void>) | undefined;
          const prevAttempts = this.attempts.get(attemptKey) ?? 0;
          this.attempts.set(attemptKey, prevAttempts + 1);
          try {
            // Only launch a worker if its existing listener is absent. Never restart an active worker.
            let live = false;
            try {
              const response = await fetch(`http://127.0.0.1:${profile.port}/_internal/readiness`, {
                headers: { "x-m365-internal-profile": name }, signal: AbortSignal.timeout(1000),
              });
              live = response.ok;
            } catch { /* stopped */ }
            if (!live) {
              stop = await this.deps.start(name, profile);
              const deadline = Date.now() + BOOT_TIMEOUT_MS;
              while (Date.now() < deadline) {
                if (this.foreground) {
                  this.attempts.set(attemptKey, prevAttempts);
                  return;
                }
                await this.deps.delay(500);
                try {
                  const response = await fetch(`http://127.0.0.1:${profile.port}/_internal/readiness`, {
                    headers: { "x-m365-internal-profile": name }, signal: AbortSignal.timeout(1000),
                  });
                  if (response.ok) { live = true; break; }
                } catch { /* booting */ }
              }
              if (!live) throw new Error(`worker ${name} did not become ready`);
            }
            if (this.foreground) {
              this.attempts.set(attemptKey, prevAttempts);
              return;
            }
            const result = await this.deps.prepare(name, profile.port, tools, id);
            (this.state.profiles[name] ??= {})[id] = result;
          } catch (error) {
            if (this.foreground) {
              this.attempts.set(attemptKey, prevAttempts);
              return;
            }
            (this.state.profiles[name] ??= {})[id] = { verified: false, pending: tools.map(t => t.function.name), error: String(error) };
          } finally {
            try { persist(this.deps.statePath, this.state); }
            catch (error) { log.info(`Tool catalog result persistence failed: ${String(error)}`); }
            if (stop) await stop();
          }
        }
      }
    } catch (error) { log.info(`Tool catalog preparation deferred: ${String(error)}`); }
    finally {
      this.running = false;
      if (this.reschedule) { this.reschedule = false; this.schedule(); }
      const knownProfiles = new Set(Object.keys(this.state.profiles));
      try {
        for (const name of Object.keys(this.deps.registry().profiles)) knownProfiles.add(name);
      } catch { /* keep saved keys */ }
      const pending = [...knownProfiles].some(name =>
        Object.keys(this.state.catalogs).some(id => !this.state.profiles[name]?.[id]?.verified && (this.attempts.get(`${name}/${id}`) ?? 0) < 3));
      if (pending && !this.foreground) {
        const timer = setTimeout(() => this.schedule(), RETRY_DELAY_MS);
        timer.unref();
      }
    }
  }

  /** For deterministic, injected-I/O tests and administrative retry triggers. */
  async flush(): Promise<void> { await this.drain(); }
}

let instance: ToolCatalogSync | undefined;
export function toolCatalogSync(): ToolCatalogSync { return instance ??= new ToolCatalogSync(); }
