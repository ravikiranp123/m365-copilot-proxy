import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two profiles must never share an MSAL app, its token cache, the tool-agent
// cache or the priority-access walls. Auth/token isolation is checked with a
// faked MSAL + fs; wall isolation is pure.

const reads: string[] = [];
const writes: string[] = [];
let appConstructions = 0;

vi.mock("./wam-auth.js", () => ({ createWamAuth: () => ({ getToken: vi.fn() }) }));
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
    return "{}";
  },
  writeFileSync: (p: string) => {
    writes.push(p);
  },
  renameSync: vi.fn(),
}));
vi.mock("@azure/msal-node", () => ({
  CryptoProvider: class {},
  PublicClientApplication: class {
    constructor() {
      appConstructions++;
    }
    getTokenCache() {
      return {
        deserialize: () => {},
        serialize: () => "{}",
        getAllAccounts: async () => [{ username: "u" }],
      };
    }
    acquireTokenSilent = async () => ({ accessToken: "tok", account: { username: "u" } });
  },
}));

beforeEach(() => {
  reads.length = 0;
  writes.length = 0;
  appConstructions = 0;
});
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

  it("reads a separate tool-agent cache file per profile", async () => {
    const { profileAccount } = await import("./account-scope.js");
    const a = profileAccount("a");
    const b = profileAccount("b");
    expect(a.agentCacheFile).not.toBe(b.agentCacheFile);
  });
});
