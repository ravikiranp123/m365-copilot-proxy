// Offline migration of the integration's config/profiles.json to this build's
// profiles.json + prod.env, on a fixture that mirrors the real config's shape:
// a shared defaults.env agent id, a profile that opts out of defaults, real
// provisioned profiles, and bare port-only probe placeholders.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProfilesConfig, buildProdEnv, classifyProfiles, resolveAgentId, notCarriedTable, formatEnvFile, migrate,
} from "./migrate-integration-profiles.mjs";

const SHARED_AGENT = "T_shared.copilotHarnessAgent";

/** A fixture shaped like the real integration config. */
const fixture = () => ({
  defaultProfile: "ato",
  defaults: {
    env: {
      M365_NATIVE_MCP_AGENT_ID: SHARED_AGENT,
      M365_STREAMHUB_MODEL_VARIANTS: "gpt-6-sol=feature.enableFluxV4",
      M365_DIRECT_TOOL_HINT: "1",
    },
    observe: { accessLog: true },
    modelPolicy: {
      allowCredits: false,
      allowMetered: true,
      routes: { "claude-opus-4.8": { transport: "streamhub", scenario: "included", agent: "native" } },
      rules: [{ allow: { model: "claude-opus-4.8" } }],
    },
  },
  routing: { mode: "auto", port: 4141 },
  profiles: {
    // Real provisioned identities (own dataDir): enabled.
    ato: { port: 4142, dataDir: "~/.config/opencode-m365/profiles/ato" },
    ravi: { port: 4149, dataDir: "~/.config/opencode-m365/profiles/ravi" },
    // Own agent id overriding the shared default: enabled, with its own id.
    special: { port: 4160, dataDir: "~/x/special", env: { M365_NATIVE_MCP_AGENT_ID: "T_own.copilotHarnessAgent" } },
    // Opts out of defaults, declares no own agent id: skipped.
    h2564: { port: 4145, dataDir: "~/x/h2564", env: {}, inheritDefaults: false, notes: "Keep stopped" },
    // Bare port-only probe placeholders: skipped.
    testuser100: { port: 4150 },
    testuser1000: { port: 4151 },
  },
});

describe("resolveAgentId", () => {
  it("prefers the profile's own agent id over the shared default", () => {
    expect(resolveAgentId("special", fixture())).toBe("T_own.copilotHarnessAgent");
  });
  it("inherits the shared default agent id when the profile has none", () => {
    expect(resolveAgentId("ato", fixture())).toBe(SHARED_AGENT);
  });
  it("resolves none when the profile opts out of defaults with no own id", () => {
    expect(resolveAgentId("h2564", fixture())).toBeUndefined();
  });
});

describe("classifyProfiles", () => {
  it("enables provisioned identities and skips opt-outs and bare placeholders", () => {
    const byName = Object.fromEntries(classifyProfiles(fixture()).map((c) => [c.name, c]));
    expect(byName.ato.enabled).toBe(true);
    expect(byName.ravi.enabled).toBe(true);
    expect(byName.special.enabled).toBe(true);
    expect(byName.h2564.enabled).toBe(false);
    expect(byName.testuser100.enabled).toBe(false);
    expect(byName.testuser1000.enabled).toBe(false);
    // The skip reasons are distinct and specific.
    expect(byName.h2564.reason).toMatch(/opts out/);
    expect(byName.testuser100.reason).toMatch(/placeholder/);
  });
});

describe("buildProfilesConfig", () => {
  it("writes only enabled profiles, each with its resolved agent id, and the default", () => {
    const cfg = buildProfilesConfig(fixture());
    expect(cfg.default).toBe("ato");
    expect(Object.keys(cfg.profiles).sort()).toEqual(["ato", "ravi", "special"]);
    expect(cfg.profiles.ato).toEqual({ enabled: true, nativeMcpAgentId: SHARED_AGENT });
    expect(cfg.profiles.special).toEqual({ enabled: true, nativeMcpAgentId: "T_own.copilotHarnessAgent" });
    expect(cfg.profiles.h2564).toBeUndefined();
    expect(cfg.profiles.testuser100).toBeUndefined();
  });
});

describe("buildProdEnv", () => {
  it("sets the switchover env and the shared agent id, and drops unread integration env", () => {
    const env = buildProdEnv(fixture());
    expect(env).toEqual({
      M365_PROFILES: "1",
      M365_NATIVE_MCP_AGENT_ID: SHARED_AGENT,
      M365_NATIVE_MCP_READONLY_HINT: "1",
      M365_TRANSPORT: "streamhub",
      M365_PAID_TURN_PROMPT: "1",
      M365_PAID_ASK_DIRECTIVE: "0",
    });
    // The unread integration env keys are not carried.
    expect(env.M365_STREAMHUB_MODEL_VARIANTS).toBeUndefined();
    expect(env.M365_DIRECT_TOOL_HINT).toBeUndefined();
  });
});

describe("notCarriedTable", () => {
  it("reports each integration-only setting as same-behaviour here", () => {
    const rows = notCarriedTable(fixture());
    const bySetting = Object.fromEntries(rows.map((r) => [r.setting, r]));
    expect(bySetting["modelPolicy.allowMetered"].sameBehaviour).toBe(true);
    expect(bySetting["modelPolicy.allowCredits"].sameBehaviour).toBe(true);
    expect(bySetting["modelPolicy.routes/rules"].sameBehaviour).toBe(true);
    expect(bySetting["env.M365_STREAMHUB_MODEL_VARIANTS"].sameBehaviour).toBe(true);
    expect(bySetting["env.M365_DIRECT_TOOL_HINT"].sameBehaviour).toBe(true);
    expect(bySetting["defaults.observe.accessLog"].sameBehaviour).toBe(true);
    expect(bySetting["routing.port / per-profile port"].sameBehaviour).toBe(true);
  });

  it("flags an allowMetered:false as a behaviour difference (this build serves metered)", () => {
    const f = fixture();
    f.defaults.modelPolicy.allowMetered = false;
    const row = notCarriedTable(f).find((r) => r.setting === "modelPolicy.allowMetered");
    expect(row.sameBehaviour).toBe(false);
  });
});

describe("formatEnvFile", () => {
  it("renders KEY=value lines with a trailing newline", () => {
    expect(formatEnvFile({ A: "1", B: "two" })).toBe("A=1\nB=two\n");
  });
});

describe("migrate (CLI, on a temp dir)", () => {
  let dir;
  afterEach(() => { if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true }); });

  function writeFixture() {
    dir = mkdtempSync(join(tmpdir(), "migrate-test-"));
    const from = join(dir, "profiles.json");
    writeFileSync(from, JSON.stringify(fixture()));
    const outDir = join(dir, "out");
    return { from, outDir };
  }

  it("writes profiles.json and prod.env to the out dir", () => {
    const { from, outDir } = writeFixture();
    const code = migrate(["--from", from, "--out-dir", outDir], { log: () => {}, errorLog: () => {} });
    expect(code).toBe(0);
    const cfg = JSON.parse(readFileSync(join(outDir, "profiles.json"), "utf-8"));
    expect(cfg.default).toBe("ato");
    expect(Object.keys(cfg.profiles).sort()).toEqual(["ato", "ravi", "special"]);
    const env = readFileSync(join(outDir, "prod.env"), "utf-8");
    expect(env).toContain("M365_PROFILES=1");
    expect(env).toContain(`M365_NATIVE_MCP_AGENT_ID=${SHARED_AGENT}`);
    expect(env).toContain("M365_PAID_ASK_DIRECTIVE=0");
    expect(env).not.toContain("M365_DIRECT_TOOL_HINT");
  });

  it("refuses to overwrite existing files without --force", () => {
    const { from, outDir } = writeFixture();
    expect(migrate(["--from", from, "--out-dir", outDir], { log: () => {}, errorLog: () => {} })).toBe(0);
    // Second run without --force fails and leaves the files as they were.
    const before = readFileSync(join(outDir, "profiles.json"), "utf-8");
    let err = "";
    expect(migrate(["--from", from, "--out-dir", outDir], { log: () => {}, errorLog: (m) => { err += m; } })).toBe(1);
    expect(err).toMatch(/refusing to overwrite/);
    expect(readFileSync(join(outDir, "profiles.json"), "utf-8")).toBe(before);
    // With --force it overwrites.
    expect(migrate(["--from", from, "--out-dir", outDir, "--force"], { log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it("writes nothing on --dry-run", () => {
    const { from, outDir } = writeFixture();
    const code = migrate(["--from", from, "--out-dir", outDir, "--dry-run"], { log: () => {}, errorLog: () => {} });
    expect(code).toBe(0);
    expect(existsSync(join(outDir, "profiles.json"))).toBe(false);
    expect(existsSync(join(outDir, "prod.env"))).toBe(false);
  });
});
