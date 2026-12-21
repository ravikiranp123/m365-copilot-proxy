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
    writeFileSync(convPath, JSON.stringify({ c1: "ato", c2: "keep" }));
    await cmdRemove("ato", { profilesFile });
    expect(JSON.parse(readFileSync(convPath, "utf-8"))).toEqual({ c2: "keep" });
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

  it("rejects a path-traversal name and never purges the config dir", async () => {
    const configDir = join(home, ".config", "opencode-m365");
    await expect(cmdRemove("..", { profilesFile, purge: true })).rejects.toThrow(/Invalid profile name/);
    expect(existsSync(configDir)).toBe(true);
    await expect(cmdRemove(".", { profilesFile, purge: true })).rejects.toThrow(/Invalid profile name/);
    expect(existsSync(configDir)).toBe(true);
  });
});
