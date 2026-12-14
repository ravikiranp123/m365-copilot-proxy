import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { profilesFilePath } from "@m365-copilot/proxy-lib";

const FORMAT_VERSION = 1;

function statePath(): string {
  const configured = process.env.M365_ADMIN_STATE_FILE?.trim();
  if (configured) return isAbsolute(configured) ? configured : resolve(process.cwd(), configured);

  const registryPath = profilesFilePath();
  const key = createHash("sha256").update(resolve(registryPath)).digest("hex").slice(0, 24);
  const stateRoot = process.env.XDG_STATE_HOME?.trim();
  const root = stateRoot && isAbsolute(stateRoot) ? stateRoot : join(homedir(), ".local", "state");
  return join(root, "m365-copilot-proxy", `managed-admin-${key}.json`);
}

function validateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("Managed admin state directory must be private and must not be a symlink.");
  }
}

export class ManagedProfileControls {
  private disabled: Set<string>;
  private readonly draining = new Set<string>();

  constructor(private readonly filePath: string) {
    validateDirectory(dirname(filePath));
    if (!existsSync(filePath)) {
      this.disabled = new Set();
      return;
    }
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
      throw new Error("Managed admin state must be a private regular file.");
    }
    const value: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !("version" in value) || value.version !== FORMAT_VERSION ||
        !("disabled" in value) || !Array.isArray(value.disabled) ||
        !value.disabled.every((item) => typeof item === "string")) {
      throw new Error("Managed admin state has an invalid format.");
    }
    this.disabled = new Set(value.disabled);
  }

  enabled(profile: string): boolean {
    return !this.disabled.has(profile);
  }

  beginDrain(profile: string): void {
    this.draining.add(profile);
  }

  cancelDrain(profile: string): void {
    this.draining.delete(profile);
  }

  isDraining(profile: string): boolean {
    return this.draining.has(profile);
  }

  availableForNewThreads(profile: string): boolean {
    return this.enabled(profile) && !this.isDraining(profile);
  }

  syncProfiles(profiles: readonly string[]): void {
    const configured = new Set(profiles);
    const next = new Set([...this.disabled].filter((profile) => configured.has(profile)));
    if (next.size !== this.disabled.size) {
      this.persist(next);
      this.disabled = next;
    }
  }

  setEnabled(profile: string, enabled: boolean): void {
    const next = new Set(this.disabled);
    if (enabled) next.delete(profile);
    else next.add(profile);
    this.persist(next);
    this.disabled = next;
  }

  disabledProfiles(): ReadonlySet<string> {
    return new Set(this.disabled);
  }

  private persist(disabled: Set<string>): void {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temporaryPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ version: FORMAT_VERSION, disabled: [...disabled].sort() }));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporaryPath, this.filePath);
      const directoryFd = openSync(dirname(this.filePath), "r");
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporaryPath); } catch { /* renamed or never created */ }
    }
  }
}

let controls: ManagedProfileControls | undefined;
let controlsPath: string | undefined;

export function managedProfileControls(): ManagedProfileControls {
  const path = statePath();
  if (!controls || controlsPath !== path) {
    controls = new ManagedProfileControls(path);
    controlsPath = path;
  }
  return controls;
}
