import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ProfileConfig, ProfileRegistry } from "./profiles.js";

const STATE_VERSION = 1;
const PROFILE_CHARS_RE = /[^A-Za-z0-9._-]+/g;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const EMAIL_HEADERS = new Set(["email", "user", "username", "upn", "userprincipalname", "user_principal_name"]);

export interface CsvPoolEntry {
  email: string;
  password: string;
  mfaSecret?: string;
  scenario?: string;
  licenseType?: string;
  transport?: string;
  name?: string;
}

export interface CsvPoolState {
  version: number;
  csvPath: string;
  csvSize: number;
  csvMtimeMs: number;
  byteOffset: number;
  headers: string[];
  provisioned: Record<string, string>; // email -> profileName
  failed: Record<string, string>; // email -> reason
}

/** Parse one RFC-4180 CSV line into trimmed fields. */
export function parseCsvFields(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function normalizeHeader(name: string): string {
  return name.trim().replace(/^\uFEFF/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

function defaultStatePath(csvPath: string): string {
  const hash = createHash("sha256").update(resolve(csvPath)).digest("hex").slice(0, 24);
  const stateRoot = process.env.XDG_STATE_HOME?.trim();
  const root = stateRoot && isAbsolute(stateRoot) ? stateRoot : join(homedir(), ".local", "state");
  return join(root, "m365-copilot-proxy", `user-pool-${hash}.json`);
}

function writePrivateAtomic(path: string, content: string, mode = 0o600): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", mode);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(tmp); } catch { /* renamed or absent */ }
  }
}

export function writeProfileRegistryAtomic(registryPath: string, registry: ProfileRegistry): void {
  const body = { $schema: "./profiles.schema.json", ...registry, profiles: registry.profiles };
  const dir = dirname(registryPath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${registryPath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o644);
    writeFileSync(fd, `${JSON.stringify(body, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, registryPath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(tmp); } catch { /* renamed or absent */ }
  }
}

function emptyState(csvPath: string, csvSize: number, csvMtimeMs: number): CsvPoolState {
  return {
    version: STATE_VERSION,
    csvPath: resolve(csvPath),
    csvSize,
    csvMtimeMs,
    byteOffset: 0,
    headers: [],
    provisioned: {},
    failed: {},
  };
}

function readNextLineFromFd(fd: number, offset: number, fileSize: number): { line: string; nextOffset: number } | null {
  if (offset >= fileSize) return null;
  const CHUNK = 4096;
  const chunks: Buffer[] = [];
  let pos = offset;
  while (pos < fileSize) {
    const buf = Buffer.alloc(Math.min(CHUNK, fileSize - pos));
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    const slice = buf.subarray(0, n);
    const nl = slice.indexOf(0x0a);
    if (nl !== -1) {
      chunks.push(slice.subarray(0, nl));
      const raw = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      return { line: raw, nextOffset: pos + nl + 1 };
    }
    chunks.push(slice);
    pos += n;
  }
  const raw = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
  return { line: raw, nextOffset: pos };
}

function rowToEntry(
  headers: readonly string[],
  values: readonly string[],
  sharedPassword?: string,
): CsvPoolEntry | null {
  const byKey: Record<string, string> = {};
  for (let i = 0; i < headers.length; i++) {
    byKey[headers[i]!] = values[i] ?? "";
  }
  const email = (
    byKey.email ||
    byKey.userprincipalname ||
    byKey.user_principal_name ||
    byKey.upn ||
    byKey.user ||
    byKey.username ||
    ""
  ).trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.includes("#ext#")) return null;
  if ((byKey.usertype || byKey.user_type || "").trim().toLowerCase() === "guest") return null;
  const password = (byKey.password || byKey.pass || sharedPassword || "").trim();
  if (!password) return null;
  const mfaSecret = (byKey.mfa_secret || byKey.mfasecret || byKey.totp || byKey.otp || "").trim() || undefined;
  const scenario = (byKey.scenario || "").trim() || undefined;
  const licenseType = (byKey.license_type || byKey.licensetype || "").trim() || undefined;
  const transport = (byKey.transport || "").trim() || undefined;
  const name = (byKey.name || byKey.profile || "").trim() || undefined;
  return {
    email,
    password,
    ...(mfaSecret ? { mfaSecret } : {}),
    ...(scenario ? { scenario } : {}),
    ...(licenseType ? { licenseType } : {}),
    ...(transport ? { transport } : {}),
    ...(name ? { name } : {}),
  };
}

/**
 * Derive a unique registry-safe profile name for a CSV account.
 * Rejects reserved names (`all`, `gateway`, `default`).
 */
export function deriveProfileName(
  email: string,
  explicitName: string | undefined,
  existingNames: Iterable<string>,
): string {
  const taken = new Set(existingNames);
  const reserved = new Set(["all", "gateway", "default"]);
  const localPart = email.split("@")[0] ?? "user";
  let base = (explicitName ?? localPart)
    .replace(PROFILE_CHARS_RE, "-")
    .replace(/^[^A-Za-z0-9]+|[-_.]+$/g, "");
  if (!base || reserved.has(base)) base = `pool-${base || "user"}`;
  base = base.slice(0, 48);
  if (!taken.has(base) && !reserved.has(base)) return base;

  const hash = createHash("sha256").update(email).digest("hex").slice(0, 6);
  const hashed = `${base.slice(0, 40)}-${hash}`;
  if (!taken.has(hashed) && !reserved.has(hashed)) return hashed;

  for (let i = 2; ; i++) {
    const candidate = `${base.slice(0, 36)}-${hash}-${i}`;
    if (!taken.has(candidate) && !reserved.has(candidate)) return candidate;
  }
}

export async function isTcpPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolvePort(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolvePort(true));
    });
  });
}

/** Pick the next unused port above configured profiles and routing port. */
export async function allocateWorkerPort(
  registry: ProfileRegistry,
  checkFree: (port: number) => Promise<boolean> = isTcpPortAvailable,
): Promise<number> {
  const used = new Set<number>();
  if (registry.routing?.port) used.add(registry.routing.port);
  let start = registry.routing?.port ?? 4141;
  for (const profile of Object.values(registry.profiles)) {
    used.add(profile.port);
    if (profile.port > start) start = profile.port;
  }
  for (let port = Math.max(4142, start + 1); port <= 65535; port++) {
    if (!used.has(port) && await checkFree(port)) return port;
  }
  throw new Error("No free TCP ports left for a dynamic profile worker");
}

/** Persistent O(1)-seek cursor over a large CSV account pool. */
export class CsvUserPoolStore {
  readonly statePath: string;
  private state: CsvPoolState | undefined;

  constructor(
    readonly csvPath: string,
    statePath?: string,
  ) {
    this.statePath = statePath
      ? (isAbsolute(statePath) ? statePath : resolve(process.cwd(), statePath))
      : defaultStatePath(csvPath);
  }

  loadState(): CsvPoolState {
    if (this.state) return this.state;
    const stat = fstatOrThrow(this.csvPath);
    if (existsSync(this.statePath)) {
      const fileStat = lstatSync(this.statePath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink() || (fileStat.mode & 0o077) !== 0) {
        throw new Error(`User pool state file ${this.statePath} must be a private regular file`);
      }
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<CsvPoolState>;
      if (parsed.version === STATE_VERSION && parsed.csvPath === resolve(this.csvPath)) {
        const sameFile = parsed.csvSize === stat.size && parsed.csvMtimeMs === stat.mtimeMs;
        this.state = {
          version: STATE_VERSION,
          csvPath: resolve(this.csvPath),
          csvSize: stat.size,
          csvMtimeMs: stat.mtimeMs,
          byteOffset: sameFile && typeof parsed.byteOffset === "number" ? parsed.byteOffset : 0,
          headers: sameFile && Array.isArray(parsed.headers) ? parsed.headers : [],
          provisioned: parsed.provisioned && typeof parsed.provisioned === "object" ? parsed.provisioned : {},
          failed: parsed.failed && typeof parsed.failed === "object" ? parsed.failed : {},
        };
        return this.state;
      }
    }
    this.state = emptyState(this.csvPath, stat.size, stat.mtimeMs);
    return this.state;
  }

  saveState(): void {
    if (!this.state) return;
    writePrivateAtomic(this.statePath, JSON.stringify(this.state, null, 2));
  }

  /** Pull the next unused, valid CSV entry starting at `byteOffset`. */
  pullNext(options: {
    sharedPassword?: string;
    skipEmails?: ReadonlySet<string>;
  } = {}): CsvPoolEntry | null {
    const state = this.loadState();
    const stat = fstatOrThrow(this.csvPath);
    if (stat.size !== state.csvSize || stat.mtimeMs !== state.csvMtimeMs) {
      state.csvSize = stat.size;
      state.csvMtimeMs = stat.mtimeMs;
      state.byteOffset = 0;
      state.headers = [];
    }

    const fd = openSync(this.csvPath, "r");
    try {
      if (state.byteOffset === 0 || state.headers.length === 0) {
        for (;;) {
          const read = readNextLineFromFd(fd, state.byteOffset, stat.size);
          if (!read) {
            this.saveState();
            return null;
          }
          state.byteOffset = read.nextOffset;
          if (!read.line.trim()) continue;
          const cols = parseCsvFields(read.line).map(normalizeHeader);
          const hasEmailHeader = cols.some((c) => EMAIL_HEADERS.has(c));
          if (hasEmailHeader) {
            state.headers = cols;
            break;
          }
          // Headerless 1-column (or email,password) CSV fallback
          state.headers = cols.length >= 2 ? ["email", "password", "mfa_secret"] : ["email"];
          const entry = rowToEntry(state.headers, parseCsvFields(read.line), options.sharedPassword);
          if (entry && !state.provisioned[entry.email] && !state.failed[entry.email] && !options.skipEmails?.has(entry.email)) {
            this.saveState();
            return entry;
          }
        }
      }

      for (;;) {
        const read = readNextLineFromFd(fd, state.byteOffset, stat.size);
        if (!read) {
          this.saveState();
          return null;
        }
        state.byteOffset = read.nextOffset;
        if (!read.line.trim()) continue;
        const values = parseCsvFields(read.line);
        const entry = rowToEntry(state.headers, values, options.sharedPassword);
        if (!entry) continue;
        if (state.provisioned[entry.email] || state.failed[entry.email] || options.skipEmails?.has(entry.email)) {
          continue;
        }
        this.saveState();
        return entry;
      }
    } finally {
      closeSync(fd);
    }
  }

  markProvisioned(email: string, profileName: string): void {
    const state = this.loadState();
    state.provisioned[email.toLowerCase()] = profileName;
    this.saveState();
  }

  markFailed(email: string, reason: string): void {
    const state = this.loadState();
    state.failed[email.toLowerCase()] = reason.slice(0, 300);
    this.saveState();
  }

  summary(): { byteOffset: number; provisionedCount: number; failedCount: number } {
    const state = this.loadState();
    return {
      byteOffset: state.byteOffset,
      provisionedCount: Object.keys(state.provisioned).length,
      failedCount: Object.keys(state.failed).length,
    };
  }
}

function fstatOrThrow(path: string): { size: number; mtimeMs: number } {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

export function writeProfileSecretsFile(
  secretsPath: string,
  entry: Pick<CsvPoolEntry, "email" | "password" | "mfaSecret">,
): void {
  const payload = {
    email: entry.email,
    password: entry.password,
    ...(entry.mfaSecret ? { mfaSecret: entry.mfaSecret } : {}),
  };
  writePrivateAtomic(secretsPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

/** Read unique account emails from existing profile secrets.json files. */
export function scanExistingProfileEmails(registry: ProfileRegistry, resolveDir: (name: string, p: ProfileConfig) => string): Set<string> {
  const emails = new Set<string>();
  for (const [name, profile] of Object.entries(registry.profiles)) {
    const secretsFile = join(resolveDir(name, profile), "secrets.json");
    if (!existsSync(secretsFile)) continue;
    try {
      const raw = JSON.parse(readFileSync(secretsFile, "utf8")) as { email?: unknown };
      if (typeof raw.email === "string" && raw.email.trim()) {
        emails.add(raw.email.trim().toLowerCase());
      }
    } catch {
      // Ignore unreadable custom credential files
    }
  }
  return emails;
}
