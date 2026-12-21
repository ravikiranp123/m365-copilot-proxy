// The offline core of the Copilot Harness package builder: it fills the three
// committed templates (manifest / agent / plugin) with the env's generated app
// id, the public origin, the proxy key and the display name, and assembles the
// files a Teams declarative-agent ZIP carries. No secret, app id or real domain
// lives in git — the templates hold placeholders, the app id lives per env under
// $HOME/.config/opencode-m365/harness, and the key comes from M365_PROXY_KEY_FILE
// at build time.
//
// `build-copilot-harness.mjs` is the CLI wrapper; the pure functions here are
// unit-tested (copilot-harness.test.mjs).
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The host of an https origin (no port, no path). */
export function hostOf(origin) {
  return new URL(origin).hostname;
}

/** The display name a build uses for an env when `--name` is not given. */
export function defaultHarnessName(env) {
  return `Copilot Harness ${env === "prod" ? "" : "Dev"}`.trim();
}

/** The per-env app-id state directory, under the given (or real) HOME. */
export function harnessStateDir(home = homedir()) {
  return join(home, ".config", "opencode-m365", "harness");
}

/** The per-env app-id state file. */
export function harnessStatePath(env, home = homedir()) {
  return join(harnessStateDir(home), `${env}.json`);
}

function readState(env, home) {
  const path = harnessStatePath(env, home);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeState(env, home, state) {
  const dir = harnessStateDir(home);
  mkdirSync(dir, { recursive: true });
  const path = harnessStatePath(env, home);
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  // writeFileSync's mode only applies when it CREATES the file; chmod so an
  // existing state file is locked down too (holds the app id).
  chmodSync(path, 0o600);
}

function bumpPatch(version) {
  const parts = String(version).split(".").map((n) => Number(n) || 0);
  while (parts.length < 3) parts.push(0);
  parts[2] += 1;
  return parts.slice(0, 3).join(".");
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Compute (without writing) the app id and version for a build of `env`.
 *
 * - First build: a fresh `crypto.randomUUID()` and version `1.0.0`.
 * - Later build: the same id, patch version bumped.
 * - `seedAppId`: adopt a given app id (must be a GUID). With no state file it is
 *   adopted at `1.0.0`; if a state file already names a DIFFERENT id, it throws
 *   rather than silently ignore the flag.
 * - `newAppId`: replace the id and reset to `1.0.0`.
 *
 * Persist the result with `persistAppId` once the build has succeeded, so a
 * failed build doesn't consume a patch version.
 */
export function computeAppId(env, { home = homedir(), seedAppId, newAppId } = {}) {
  if (seedAppId !== undefined && !GUID_RE.test(seedAppId)) {
    throw new Error(`--app-id must be a GUID, got ${JSON.stringify(seedAppId)}`);
  }
  const existing = readState(env, home);
  if (newAppId || !existing) {
    // Reset to 1.0.0 with the given id when one is supplied, else a fresh GUID.
    return { appId: seedAppId ?? randomUUID(), version: "1.0.0" };
  }
  if (seedAppId && seedAppId.toLowerCase() !== String(existing.appId).toLowerCase()) {
    throw new Error(`--app-id ${seedAppId} differs from the stored id ${existing.appId} for ${env}; use --new-app-id to replace it`);
  }
  return { appId: existing.appId, version: bumpPatch(existing.version) };
}

/** Persist the computed app id/version for `env` (0600). */
export function persistAppId(env, { appId, version }, { home = homedir() } = {}) {
  writeState(env, home, { appId, version });
}

/** Compute and persist in one step; kept for callers/tests that don't separate
 *  the build from the state write. */
export function resolveAppId(env, options = {}) {
  const { home = homedir() } = options;
  const result = computeAppId(env, options);
  persistAppId(env, result, { home });
  return result;
}

function fillTemplate(name, replacements) {
  let text = readFileSync(join(HERE, name), "utf8");
  for (const [key, value] of Object.entries(replacements)) {
    // JSON-escape the value so a name with a quote can't break the document.
    const escaped = JSON.stringify(value).slice(1, -1);
    text = text.replaceAll(`{{${key}}}`, escaped);
  }
  return JSON.parse(text);
}

/** The Teams manifest for a build. `validDomains` comes from the origin host. */
export function buildHarnessManifest({ appId, version, origin, name }) {
  return fillTemplate("copilot-harness.manifest.json", {
    APP_ID: appId,
    VERSION: version,
    NAME: name,
    HOST: hostOf(origin),
  });
}

/** The API plugin: a dynamic RemoteMCPServer pointed at the keyed /mcp url. */
export function buildHarnessPlugin({ origin, key }) {
  const base = origin.replace(/\/+$/, "");
  const url = `${base}/${encodeURIComponent(key)}/mcp`;
  return fillTemplate("copilot-harness.plugin.json", { MCP_URL: url });
}

/** The declarative agent. */
export function buildHarnessAgent({ name }) {
  return fillTemplate("copilot-harness.agent.json", { NAME: name });
}

// --- minimal solid-color PNG encoder (RGBA, one IDAT), as build-package.mjs ---
export function png(w, h, [r, g, b, a]) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 4 + 1);
    raw[o] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const p = o + 1 + x * 4;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = a;
    }
  }
  const idat = deflateSync(raw);
  const crcTable = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b2 of buf) c = crcTable[(c ^ b2) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const t = Buffer.from(type, "ascii");
    const cr = Buffer.alloc(4);
    cr.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Every file a harness ZIP carries, assembled from an env's inputs. */
export function buildHarnessPackage({ appId, version, origin, name, key }) {
  return {
    "manifest.json": JSON.stringify(buildHarnessManifest({ appId, version, origin, name }), null, 2),
    "declarativeAgent.json": JSON.stringify(buildHarnessAgent({ name }), null, 2),
    "ai-plugin.json": JSON.stringify(buildHarnessPlugin({ origin, key }), null, 2),
    "color.png": png(192, 192, [0, 120, 212, 255]),
    "outline.png": png(32, 32, [255, 255, 255, 255]),
  };
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC32_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP archive (store method, no compression) of `files` (name → string or
 * Buffer). Deterministic: a fixed timestamp, so two builds of the same inputs
 * are byte-identical. Microsoft's upload accepts the stored method.
 */
export function zipBytes(files) {
  const entries = Object.entries(files).map(([name, data]) => ({
    name,
    data: Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"),
  }));
  const chunks = [];
  const central = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 0x21; // 1980-01-01
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
