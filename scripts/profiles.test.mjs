// The offline parts of the profiles CLI: add → list → disable → default → rm
// --purge against a temp profiles.json, and usage reading a recorded metering
// snapshot. The headless sign-in is injected (opts.sign), so no network is hit.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cmdAdd,
  cmdList,
  cmdRemove,
  cmdSetDefault,
  cmdSetEnabled,
  cmdUsage,
  cmdSync,
  main,
  parseArgs,
} from "./profiles.mjs";

// The CLI resolves profile dirs through core's profileAccount(), which is rooted
// at ~/.config/opencode-m365/profiles/<name>. Point HOME at a temp dir so add/rm
// --purge touch only the sandbox.
let home;
let profilesFile;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "profiles-cli-"));
  process.env.HOME = home;
  process.env.M365_PROFILES = "1";
  profilesFile = join(home, ".config", "opencode-m365", "profiles.json");
  mkdirSync(join(home, ".config", "opencode-m365"), { recursive: true });
});
afterEach(() => {
  delete process.env.M365_PROFILES;
  rmSync(home, { recursive: true, force: true });
});

function config() {
  return JSON.parse(readFileSync(profilesFile, "utf-8"));
}

describe("profiles CLI", () => {
  it("add → list → disable → default → rm --purge round-trips", async () => {
    let signed = 0;
    await cmdAdd("ato", { profilesFile, email: "a@x.invalid", password: "p", mfa: "m", sign: () => { signed++; } });
    await cmdAdd("beta", { profilesFile, email: "b@x.invalid", password: "p", mfa: "m", sign: () => { signed++; } });
    expect(signed).toBe(2);

    // First profile is the default; both enabled; secrets written 0600.
    let c = config();
    expect(c.default).toBe("ato");
    expect(c.profiles.ato.enabled).toBe(true);
    expect(c.profiles.beta.enabled).toBe(true);
    const atoSecrets = join(home, ".config", "opencode-m365", "profiles", "ato", "secrets.json");
    expect(JSON.parse(readFileSync(atoSecrets, "utf-8")).email).toBe("a@x.invalid");

    const list = await cmdList({ profilesFile });
    expect(list.some((l) => l.startsWith("ato") && l.includes("default"))).toBe(true);
    expect(list.some((l) => l.startsWith("beta") && l.includes("enabled"))).toBe(true);

    await cmdSetDefault("beta", { profilesFile });
    expect(config().default).toBe("beta");

    await cmdSetEnabled("ato", false, { profilesFile });
    expect(config().profiles.ato.enabled).toBe(false);

    await cmdRemove("ato", { profilesFile, purge: true });
    expect(config().profiles.ato).toBeUndefined();
    expect(existsSync(join(home, ".config", "opencode-m365", "profiles", "ato"))).toBe(false);
  });

  it("rm drops the profile's conversation pins", async () => {
    await cmdAdd("ato", { profilesFile, email: "a", password: "p", mfa: "m", sign: () => {} });
    const convPath = join(home, ".config", "opencode-m365", "conversations.json");
    const at = "2026-12-22T00:00:00.000Z";
    writeFileSync(convPath, JSON.stringify({ c1: "ato", c2: "keep", c3: { profile: "ato", at }, c4: { profile: "keep", at } }));
    await cmdRemove("ato", { profilesFile });
    expect(JSON.parse(readFileSync(convPath, "utf-8"))).toEqual({ c2: "keep", c4: { profile: "keep", at } });
  });

  it("saves the profile disabled when sign-in fails (no broken live profile)", async () => {
    await expect(
      cmdAdd("ato", { profilesFile, email: "a", password: "p", mfa: "m", sign: () => { throw new Error("bad creds"); } }),
    ).rejects.toThrow(/Sign-in failed/);
    const c = config();
    expect(c.profiles.ato.enabled).toBe(false);
    expect(c.default).not.toBe("ato");
  });

  it("--no-signin skips the sign-in", async () => {
    let signed = 0;
    await cmdAdd("ato", { profilesFile, email: "a", password: "p", mfa: "m", signIn: false, sign: () => { signed++; } });
    expect(signed).toBe(0);
  });

  it("usage reports recorded budgets and a hint when none is recorded", async () => {
    await cmdAdd("ato", { profilesFile, email: "a", password: "p", mfa: "m", signIn: false });
    await cmdAdd("beta", { profilesFile, email: "b", password: "p", mfa: "m", signIn: false });
    // Record a metering snapshot for ato only.
    const { recordMetering, runInAccount, profileAccount } = await import(
      join(process.cwd(), "packages", "core", "dist", "index.mjs")
    );
    runInAccount(profileAccount("ato"), () =>
      recordMetering({ ClaudeOpusQuery75: 10, ClaudeOpusQueryDaily: 5 }),
    );
    const lines = await cmdUsage({ profilesFile });
    expect(lines.some((l) => l.startsWith("ato") && /\/day/.test(l))).toBe(true);
    expect(lines.some((l) => l.startsWith("beta") && /no metering/.test(l))).toBe(true);
  });

  it("rejects a name with a slash", async () => {
    await expect(cmdAdd("a/b", { profilesFile, signIn: false })).rejects.toThrow(/Invalid profile name/);
  });

  it("add --secrets copies the file, --mfa-secret aliases --mfa, --native-agent pins the agent", async () => {
    const src = join(home, "secrets.src.json");
    writeFileSync(src, JSON.stringify({ email: "s@x.invalid", password: "p", mfaSecret: "m" }));
    await cmdAdd("sec", { profilesFile, secrets: src, nativeAgent: "T_x.copilotHarnessAgent", signIn: false });
    const dir = join(home, ".config", "opencode-m365", "profiles", "sec");
    expect(JSON.parse(readFileSync(join(dir, "secrets.json"), "utf-8")).email).toBe("s@x.invalid");
    expect(config().profiles.sec).toEqual({ enabled: true, nativeMcpAgentId: "T_x.copilotHarnessAgent" });
    expect(parseArgs(["add", "x", "--mfa-secret", "SEED"]).flags["mfa-secret"]).toBe("SEED");
  });

  it("refuses retired and unknown flags instead of swallowing them", async () => {
    await expect(main(["add", "x", "--port", "4143"])).rejects.toThrow(/--port is not used/);
    await expect(main(["add", "x", "--bogus", "1"])).rejects.toThrow(/Unknown flag for add: --bogus/);
    await expect(main(["usage", "--purge"])).rejects.toThrow(/Unknown flag for usage/);
    expect(() => parseArgs(["add", "x", "--email"])).toThrow(/needs a value/);
  });

  it("usage limits to the named profiles and rejects an unknown one", async () => {
    await cmdAdd("ato", { profilesFile, email: "a", password: "p", mfa: "m", signIn: false });
    await cmdAdd("beta", { profilesFile, email: "b", password: "p", mfa: "m", signIn: false });
    const lines = await cmdUsage({ profilesFile, names: ["beta"] });
    expect(lines.every((l) => l.startsWith("beta"))).toBe(true);
    await expect(cmdUsage({ profilesFile, names: ["nope"] })).rejects.toThrow(/No such profile: nope/);
  });

  it("sync replaces pi's m365 models with the proxy's bare ids, keeping other providers", async () => {
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        ollama: { baseUrl: "http://localhost:11434/v1", models: [{ id: "llama" }] },
        m365: { baseUrl: "http://localhost:4141/v1", models: [{ id: "retired-model", name: "retired-model" }] },
      },
      other: 1,
    }));
    const keyFile = join(home, "key");
    writeFileSync(keyFile, "sekret\n");
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, auth: init.headers.Authorization };
      return { ok: true, json: async () => ({ data: [{ id: "claude-opus-4.8" }, { id: "gpt-6-sol" }, { id: "ato/claude-opus-4.8" }, { id: "gpt-6-sol" }] }) };
    };
    const out = await cmdSync({ env: { PORT: "4999", M365_PROXY_KEY_FILE: keyFile }, fetchImpl, agentDir });
    expect(seen).toEqual({ url: "http://localhost:4999/v1/models", auth: "Bearer sekret" });
    expect(out[0]).toMatch(/wrote 2 model\(s\)/);
    const written = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf-8"));
    expect(written.other).toBe(1);
    expect(written.providers.ollama.models).toEqual([{ id: "llama" }]);
    expect(written.providers.m365).toMatchObject({ baseUrl: "http://localhost:4999/v1", apiKey: "sekret", api: "openai-completions" });
    expect(written.providers.m365.models.map((m) => m.id)).toEqual(["claude-opus-4.8", "gpt-6-sol"]);
  });

  it("sync fails loudly on a bad response and on an empty catalog", async () => {
    const agentDir = join(home, ".pi", "agent");
    await expect(cmdSync({ env: {}, agentDir, fetchImpl: async () => ({ ok: false, status: 401, statusText: "Unauthorized" }) }))
      .rejects.toThrow(/returned 401/);
    await expect(cmdSync({ env: {}, agentDir, fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) }))
      .rejects.toThrow(/no usable models/);
    expect(existsSync(join(agentDir, "models.json"))).toBe(false);
  });

  it("rejects a path-traversal name and never purges the config dir", async () => {
    const configDir = join(home, ".config", "opencode-m365");
    await expect(cmdRemove("..", { profilesFile, purge: true })).rejects.toThrow(/Invalid profile name/);
    expect(existsSync(configDir)).toBe(true);
    await expect(cmdRemove(".", { profilesFile, purge: true })).rejects.toThrow(/Invalid profile name/);
    expect(existsSync(configDir)).toBe(true);
  });
});
