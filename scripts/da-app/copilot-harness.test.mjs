// The offline parts of the Copilot Harness package builder: app-id lifecycle,
// manifest/plugin/agent shaping, URL + key injection, validDomains, and the
// refuses-tracked-output guard. No network, no admin center.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHarnessAgent,
  buildHarnessManifest,
  buildHarnessPackage,
  buildHarnessPlugin,
  computeAppId,
  harnessStatePath,
  hostOf,
  resolveAppId,
  zipBytes,
} from "./copilot-harness.mjs";

let HOME;
beforeEach(() => {
  HOME = mkdtempSync(join(tmpdir(), "harness-home-"));
});
afterEach(() => {
  rmSync(HOME, { recursive: true, force: true });
});

describe("hostOf", () => {
  it("takes the host of an https origin", () => {
    expect(hostOf("https://copilot-harness-dev.ravimakes.com")).toBe("copilot-harness-dev.ravimakes.com");
    expect(hostOf("https://copilot-harness.ravimakes.com:4141/")).toBe("copilot-harness.ravimakes.com");
  });
});

describe("resolveAppId", () => {
  it("generates an id and 1.0.0 on the first build, then reuses the id and bumps the patch", () => {
    const first = resolveAppId("dev", { home: HOME });
    expect(first.appId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.version).toBe("1.0.0");
    // The state file is written 0600.
    const mode = statSync(harnessStatePath("dev", HOME)).mode & 0o777;
    expect(mode).toBe(0o600);

    const second = resolveAppId("dev", { home: HOME });
    expect(second.appId).toBe(first.appId);
    expect(second.version).toBe("1.0.1");
    expect(resolveAppId("dev", { home: HOME }).version).toBe("1.0.2");
  });

  it("gives distinct ids to distinct envs", () => {
    const dev = resolveAppId("dev", { home: HOME });
    const prod = resolveAppId("prod", { home: HOME });
    expect(dev.appId).not.toBe(prod.appId);
  });

  it("seeds a given app id once with --app-id, then reuses it", () => {
    const seed = "12345678-1234-1234-1234-1234567890ab";
    const first = resolveAppId("dev", { home: HOME, seedAppId: seed });
    expect(first.appId).toBe(seed);
    expect(first.version).toBe("1.0.0");
    // A later build without the flag keeps the seeded id and bumps.
    expect(resolveAppId("dev", { home: HOME }).appId).toBe(seed);
  });

  it("replaces the id with --new-app-id and resets the version", () => {
    const first = resolveAppId("dev", { home: HOME });
    const replaced = resolveAppId("dev", { home: HOME, newAppId: true });
    expect(replaced.appId).not.toBe(first.appId);
    expect(replaced.version).toBe("1.0.0");
  });

  it("rejects a non-GUID --app-id (F18)", () => {
    expect(() => computeAppId("dev", { home: HOME, seedAppId: "not-a-guid" })).toThrow(/GUID/);
  });

  it("throws when --app-id differs from the stored id (F18)", () => {
    const seed = "12345678-1234-1234-1234-1234567890ab";
    resolveAppId("dev", { home: HOME, seedAppId: seed });
    const other = "87654321-4321-4321-4321-0987654321ba";
    expect(() => computeAppId("dev", { home: HOME, seedAppId: other })).toThrow(/differs from the stored id/);
    // The SAME id is accepted (adopts, bumps).
    expect(computeAppId("dev", { home: HOME, seedAppId: seed }).version).toBe("1.0.1");
    // --new-app-id with a given --app-id adopts the new one at 1.0.0.
    expect(computeAppId("dev", { home: HOME, seedAppId: other, newAppId: true }).appId).toBe(other);
  });

  it("computeAppId does not write state until persisted (F19)", () => {
    const { appId } = computeAppId("dev", { home: HOME });
    // No state file yet.
    expect(() => statSync(harnessStatePath("dev", HOME))).toThrow();
    void appId;
  });
});

describe("buildHarnessManifest", () => {
  const manifest = buildHarnessManifest({
    appId: "app-guid",
    version: "1.0.3",
    origin: "https://copilot-harness-dev.ravimakes.com",
    name: "Workspace Assistant Dev",
  });
  it("carries the id, version and the declarative agent", () => {
    expect(manifest.id).toBe("app-guid");
    expect(manifest.version).toBe("1.0.3");
    expect(manifest.copilotAgents.declarativeAgents[0]).toEqual({ id: "copilotHarnessAgent", file: "declarativeAgent.json" });
  });
  it("sets validDomains from the origin host", () => {
    expect(manifest.validDomains).toEqual(["copilot-harness-dev.ravimakes.com"]);
  });
  it("uses the display name", () => {
    expect(manifest.name.short).toBe("Workspace Assistant Dev");
  });
  it("escapes a name with quotes/backslashes so the JSON stays valid (F26)", () => {
    const m = buildHarnessManifest({
      appId: "a",
      version: "1.0.0",
      origin: "https://h.example",
      name: 'Weird "Name" \\ end',
    });
    // Round-trips through fillTemplate's JSON.parse: the value is intact, not broken.
    expect(m.name.short).toBe('Weird "Name" \\ end');
  });
});

describe("buildHarnessPlugin", () => {
  const plugin = buildHarnessPlugin({ origin: "https://copilot-harness-dev.ravimakes.com", key: "s3cret" });
  it("is a dynamic RemoteMCPServer in the workspace namespace", () => {
    expect(plugin.namespace).toBe("workspace");
    expect(plugin.functions).toEqual([]);
    expect(plugin.runtimes[0].type).toBe("RemoteMCPServer");
    expect(plugin.runtimes[0].run_for_functions).toEqual(["*"]);
    expect(plugin.runtimes[0].auth).toEqual({ type: "None" });
  });
  it("names the plugin \"Workspace Connector\" so the wildcard permission row is * (Workspace Connector)", () => {
    expect(plugin.name_for_human).toBe("Workspace Connector");
  });
  it("injects the keyed /mcp url", () => {
    expect(plugin.runtimes[0].spec.url).toBe("https://copilot-harness-dev.ravimakes.com/s3cret/mcp");
  });
});

describe("buildHarnessAgent", () => {
  const agent = buildHarnessAgent({ name: "Workspace Assistant Dev" });
  it("names the workspaceTools action and makes no read-only claim", () => {
    expect(agent.actions[0]).toEqual({ id: "workspaceTools", file: "ai-plugin.json" });
    expect(JSON.stringify(agent).toLowerCase()).not.toContain("read-only");
    expect(JSON.stringify(agent).toLowerCase()).not.toContain("read only");
  });
});

describe("zipBytes", () => {
  it("writes a stored-method zip with a readable local-file header per entry", () => {
    const pkg = buildHarnessPackage({ appId: "a", version: "1.0.0", origin: "https://h.example", name: "N", key: "k" });
    const zip = zipBytes(pkg);
    // Local file header signature.
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    // End-of-central-directory record present and counts every file.
    const eocdSig = 0x06054b50;
    let eocd = -1;
    for (let i = zip.length - 22; i >= 0; i--) if (zip.readUInt32LE(i) === eocdSig) { eocd = i; break; }
    expect(eocd).toBeGreaterThanOrEqual(0);
    expect(zip.readUInt16LE(eocd + 10)).toBe(Object.keys(pkg).length);
    // Deterministic: same inputs, same bytes.
    expect(zipBytes(buildHarnessPackage({ appId: "a", version: "1.0.0", origin: "https://h.example", name: "N", key: "k" })).equals(zip)).toBe(true);
  });
});

describe("the committed templates carry no secret", () => {
  it("has placeholders only — no key, app id or real domain in the tracked templates", () => {
    const here = new URL(".", import.meta.url).pathname;
    for (const f of ["copilot-harness.manifest.json", "copilot-harness.agent.json", "copilot-harness.plugin.json"]) {
      const text = readFileSync(join(here, f), "utf8");
      // No obvious GUID baked in.
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      // No real ravimakes host baked in.
      expect(text).not.toMatch(/ravimakes\.com/);
    }
  });
});
