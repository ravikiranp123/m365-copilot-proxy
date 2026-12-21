import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", () => ({ mkdirSync: vi.fn() }));

const CONFIG_DIR = join(homedir(), ".config", "opencode-m365");

describe("account-scope", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("default account uses today's single-account layout", async () => {
    const { defaultAccount } = await import("./account-scope.js");
    const a = defaultAccount();
    expect(a.name).toBe("default");
    expect(a.dir).toBe(CONFIG_DIR);
    expect(a.cacheFile).toBe(join(CONFIG_DIR, "msal-cache.json"));
    expect(a.secretsFile).toBe(join(CONFIG_DIR, "secrets.json"));
    expect(a.browserProfileDir).toBe(join(CONFIG_DIR, "browser-profile"));
    expect(a.agentCacheFile).toBe(join(CONFIG_DIR, "agent-id.json"));
    expect(a.nativeMcpAgentId).toBeUndefined();
  });

  it("default account honours the legacy file env overrides", async () => {
    vi.stubEnv("M365_CACHE_FILE", "/tmp/custom-cache.json");
    vi.stubEnv("M365_SECRETS_FILE", "/tmp/custom-secrets.json");
    vi.stubEnv("M365_BROWSER_PROFILE", "/tmp/custom-browser");
    vi.stubEnv("M365_NATIVE_MCP_AGENT_ID", "  T_x.copilotHarnessAgent  ");
    const { defaultAccount } = await import("./account-scope.js");
    const a = defaultAccount();
    expect(a.cacheFile).toBe("/tmp/custom-cache.json");
    expect(a.secretsFile).toBe("/tmp/custom-secrets.json");
    expect(a.browserProfileDir).toBe("/tmp/custom-browser");
    expect(a.nativeMcpAgentId).toBe("T_x.copilotHarnessAgent");
  });

  it("profile account nests every file under profiles/<name>/", async () => {
    const { profileAccount, PROFILES_DIR } = await import("./account-scope.js");
    const a = profileAccount("ato");
    expect(a.name).toBe("ato");
    expect(a.dir).toBe(join(PROFILES_DIR, "ato"));
    expect(a.cacheFile).toBe(join(PROFILES_DIR, "ato", "msal-cache.json"));
    expect(a.secretsFile).toBe(join(PROFILES_DIR, "ato", "secrets.json"));
    expect(a.browserProfileDir).toBe(join(PROFILES_DIR, "ato", "browser-profile"));
    expect(a.agentCacheFile).toBe(join(PROFILES_DIR, "ato", "agent-id.json"));
    const b = profileAccount("beta", { nativeMcpAgentId: " agent-b " });
    expect(b.nativeMcpAgentId).toBe("agent-b");
  });

  it("currentAccount is the default outside any scope and the scope inside runInAccount", async () => {
    const { currentAccount, runInAccount, defaultAccount, profileAccount } = await import("./account-scope.js");
    expect(currentAccount()).toBe(defaultAccount());
    const ato = profileAccount("ato");
    const seen = runInAccount(ato, () => currentAccount());
    expect(seen).toBe(ato);
    expect(currentAccount()).toBe(defaultAccount());
  });

  it("runInAccount keeps the scope across awaits and isolates concurrent scopes", async () => {
    const { currentAccount, runInAccount, profileAccount } = await import("./account-scope.js");
    const a = profileAccount("a");
    const b = profileAccount("b");
    const nameAfterTick = (scope: typeof a) =>
      runInAccount(scope, async () => {
        // Yield twice so the two scopes interleave without a wall-clock timer.
        await Promise.resolve();
        await Promise.resolve();
        return currentAccount().name;
      });
    const [na, nb] = await Promise.all([nameAfterTick(a), nameAfterTick(b)]);
    expect(na).toBe("a");
    expect(nb).toBe("b");
  });

  it("scopeSessionKey is a no-op on the default account and for an absent key", async () => {
    const { scopeSessionKey, runInAccount, profileAccount } = await import("./account-scope.js");
    expect(scopeSessionKey("k")).toBe("k"); // outside any scope = default
    expect(scopeSessionKey(undefined)).toBeUndefined();
    const def = runInAccount(profileAccount("default"), () => scopeSessionKey("k"));
    expect(def).toBe("k");
  });

  it("scopeSessionKey namespaces a key per profile so a move yields a fresh one", async () => {
    const { scopeSessionKey, runInAccount, profileAccount } = await import("./account-scope.js");
    const a = runInAccount(profileAccount("a"), () => scopeSessionKey("k"));
    const b = runInAccount(profileAccount("b"), () => scopeSessionKey("k"));
    expect(a).not.toBe(b);
    expect(a).toContain("k");
    expect(b).toContain("k");
  });
});
