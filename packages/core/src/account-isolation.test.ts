import { join } from "node:path";
import { homedir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two profiles must never share an MSAL app, its token cache, the tool-agent
// cache or the priority-access walls. Auth/token isolation is checked with a
// faked MSAL + fs; wall isolation is pure.

const reads: string[] = [];
const writes: string[] = [];
/** Files written (or seeded) during a test; any other read returns "{}". */
const files = new Map<string, string>();
let appConstructions = 0;

// The Windows broker: two signed-in accounts, and the one its picker returns.
const accA = { username: "a@example.com", nativeAccountId: "a" };
const accB = { username: "b@example.com", nativeAccountId: "b" };
let brokerAccounts = [accA, accB];
let picked = accA;
const brokerResult = (account: { nativeAccountId: string }) => ({
  accessToken: `tok-${account.nativeAccountId}`,
  fromPlatformBroker: true,
  account,
});

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "win32",
}));
vi.mock("@azure/msal-node-extensions", () => ({
  NativeBrokerPlugin: class {
    isBrokerAvailable = true;
  },
}));
vi.mock("./storage.js", () => ({
  CachePersistenceError: class extends Error {},
  atomicWritePrivate: (p: string) => {
    writes.push(p);
  },
}));
vi.mock("node:fs", () => ({
  existsSync: () => true,
  mkdirSync: vi.fn(),
  readFileSync: (p: string) => {
    reads.push(p);
    const data = files.get(p);
    if (data !== undefined) return data;
    if (p.endsWith("wam-account.json")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return "{}";
  },
  writeFileSync: (p: string, data: string) => {
    writes.push(p);
    files.set(p, String(data));
  },
  renameSync: vi.fn(),
}));
vi.mock("@azure/msal-node", () => ({
  CryptoProvider: class {},
  PublicClientApplication: class {
    private readonly broker: boolean;
    constructor(config: { broker?: unknown }) {
      this.broker = Boolean(config?.broker);
      if (!this.broker) appConstructions++;
    }
    getAllAccounts = async () => brokerAccounts;
    acquireTokenInteractive = async () => brokerResult(picked);
    getTokenCache() {
      return {
        deserialize: () => {},
        serialize: () => "{}",
        getAllAccounts: async () => [{ username: "u" }],
      };
    }
    acquireTokenSilent = async (request: { account: { nativeAccountId: string } }) =>
      this.broker ? brokerResult(request.account) : { accessToken: "tok", account: { username: "u" } };
  },
}));

beforeEach(() => {
  reads.length = 0;
  writes.length = 0;
  files.clear();
  appConstructions = 0;
  brokerAccounts = [accA, accB];
  picked = accA;
});

function stubWamEnv(): void {
  vi.stubEnv("M365_AUTH_MODE", "wam");
  vi.stubEnv("M365_PROFILES", "1");
  vi.stubEnv("M365_LOGIN_HINT", "");
  vi.stubEnv("M365_ENABLE_INTERACTIVE_APPROVAL", "1");
  vi.stubEnv("M365_NO_INTERACTIVE", "");
}

const wamFile = (dir: string) => join(dir, "wam-account.json");
/** Where the single global WAM selection used to live; auth.ts writes it there. */
const LEGACY_WAM_FILE = join(homedir(), ".config", "opencode-m365", "wam-account.json");
/** auth.ts's first-party client id: a saved selection only counts for it. */
const CLIENT_ID = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
afterEach(() => vi.unstubAllEnvs());

describe("account isolation", () => {
  it("builds a separate MSAL app and reads a separate cache file per profile", async () => {
    const { runInAccount, profileAccount } = await import("./account-scope.js");
    const { getTokenSilent } = await import("./auth.js");
    const a = profileAccount("a");
    const b = profileAccount("b");

    await runInAccount(a, () => getTokenSilent());
    await runInAccount(b, () => getTokenSilent());
    // A second turn on a must reuse a's app, not build a third.
    await runInAccount(a, () => getTokenSilent());

    expect(appConstructions).toBe(2);
    expect(reads).toContain(a.cacheFile);
    expect(reads).toContain(b.cacheFile);
    expect(writes).toContain(a.cacheFile);
    expect(writes).toContain(b.cacheFile);
    expect(a.cacheFile).not.toBe(b.cacheFile);
  });

  it("keeps priority-access walls per profile", async () => {
    const { runInAccount, profileAccount } = await import("./account-scope.js");
    const { notePriorityAccessExhausted, activePriorityAccessExhaustion, resetPriorityAccessState } = await import(
      "./priority-access.js"
    );
    resetPriorityAccessState();
    const a = profileAccount("a");
    const b = profileAccount("b");
    const now = new Date("2026-09-16T12:00:00Z");
    const wall = { window: "day" as const, resetsAt: new Date("2026-09-17T00:00:00Z"), message: "out" };

    runInAccount(a, () => notePriorityAccessExhausted("opus", wall, now));
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", now))).toBe(wall);
    expect(runInAccount(b, () => activePriorityAccessExhaustion("opus", now))).toBeNull();
    resetPriorityAccessState();
  });

  it("keeps the WAM account selection per profile", async () => {
    stubWamEnv();
    const { runInAccount, profileAccount } = await import("./account-scope.js");
    const { getTokenSilent, getTokenForScope } = await import("./auth.js");
    const a = profileAccount("wam-a");
    const b = profileAccount("wam-b");

    picked = accA;
    await expect(runInAccount(a, () => getTokenForScope(["chat"]))).resolves.toBe("tok-a");
    // B has chosen nothing yet: with two broker accounts it gets no token, never A's.
    await expect(runInAccount(b, () => getTokenSilent())).resolves.toBeNull();

    picked = accB;
    await expect(runInAccount(b, () => getTokenForScope(["chat"]))).resolves.toBe("tok-b");
    await expect(runInAccount(a, () => getTokenSilent())).resolves.toBe("tok-a");
    await expect(runInAccount(b, () => getTokenSilent())).resolves.toBe("tok-b");

    expect(writes.filter((p) => p.endsWith("wam-account.json"))).toEqual([wamFile(a.dir), wamFile(b.dir)]);
    expect(reads).not.toContain(LEGACY_WAM_FILE);
  });

  it("applies M365_LOGIN_HINT to the default account only", async () => {
    stubWamEnv();
    vi.stubEnv("M365_LOGIN_HINT", accA.username);
    const { runInAccount, profileAccount } = await import("./account-scope.js");
    const { getTokenSilent } = await import("./auth.js");

    await expect(getTokenSilent()).resolves.toBe("tok-a");
    await expect(runInAccount(profileAccount("wam-hint"), () => getTokenSilent())).resolves.toBeNull();
  });

  it("migrates the legacy WAM selection for the default account, never for a profile", async () => {
    stubWamEnv();
    files.set(LEGACY_WAM_FILE, JSON.stringify({ clientId: CLIENT_ID, accountId: accB.nativeAccountId }));
    const { runInAccount, profileAccount, defaultAccount } = await import("./account-scope.js");
    const { getTokenSilent } = await import("./auth.js");

    const profile = profileAccount("wam-legacy");
    await expect(runInAccount(profile, () => getTokenSilent())).resolves.toBeNull();
    expect(reads).not.toContain(LEGACY_WAM_FILE);

    // A default account whose cache lives elsewhere picks up the old selection once.
    vi.stubEnv("M365_CACHE_FILE", join("/elsewhere", "msal-cache.json"));
    const def = defaultAccount();
    await expect(getTokenSilent()).resolves.toBe("tok-b");
    expect(files.get(wamFile(join("/elsewhere")))).toBe(
      JSON.stringify({ clientId: CLIENT_ID, accountId: accB.nativeAccountId }),
    );
    expect(def.cacheFile).toBe(join("/elsewhere", "msal-cache.json"));
  });

  it("reads a separate tool-agent cache file per profile", async () => {
    const { profileAccount } = await import("./account-scope.js");
    const a = profileAccount("a");
    const b = profileAccount("b");
    expect(a.agentCacheFile).not.toBe(b.agentCacheFile);
  });
});
