import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  secretsExist: false,
  browser: vi.fn(),
  readSecrets: vi.fn(),
}));
vi.mock("./wam-auth.js", () => ({
  createWamAuth: () => ({ getToken: mocks.getToken }),
}));
vi.mock("node:fs", () => ({
  existsSync: () => mocks.secretsExist,
  mkdirSync: vi.fn(),
  readFileSync: mocks.readSecrets,
  writeFileSync: vi.fn(),
}));
vi.mock("@azure/msal-node", () => ({
  PublicClientApplication: class {
    getTokenCache() { return { getAllAccounts: async () => [] }; }
  },
}));

vi.mock("playwright", () => ({ chromium: { launchPersistentContext: mocks.browser } }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.secretsExist = false;

  vi.stubEnv("M365_AUTH_MODE", "wam");
  vi.stubEnv("M365_ENABLE_INTERACTIVE_APPROVAL", "1");
  vi.stubEnv("M365_NO_INTERACTIVE", "");
  mocks.getToken.mockResolvedValue("native-token");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("authentication mode routing", () => {
  it("preserves browser authentication as the default", async () => {
    vi.stubEnv("M365_AUTH_MODE", "");
    vi.stubEnv("M365_NO_INTERACTIVE", "1");
    const auth = await import("./auth.js");
    await expect(auth.getTokenSilent()).resolves.toBeNull();
    await expect(auth.getToken()).rejects.toThrow("No cached token");
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it("routes chat, extra scopes and manual reauthentication through WAM", async () => {
    const auth = await import("./auth.js");
    await expect(auth.getToken()).resolves.toBe("native-token");
    await expect(auth.getTokenForScope(["extra-scope"])).resolves.toBe("native-token");
    await expect(auth.forceReauth()).resolves.toBe(true);
    await expect(auth.loginAutomated("unused", "unused", "unused")).resolves.toBe("native-token");
    expect(mocks.getToken).toHaveBeenCalledWith(["extra-scope"], true);
    expect(mocks.getToken).toHaveBeenCalledTimes(4);
  });

  it("never permits interaction in silent mode or when explicitly vetoed", async () => {
    const auth = await import("./auth.js");
    await auth.getTokenSilent();
    expect(mocks.getToken).toHaveBeenLastCalledWith(expect.any(Array), false);
    vi.stubEnv("M365_NO_INTERACTIVE", "1");
    await auth.getToken();
    expect(mocks.getToken).toHaveBeenLastCalledWith(expect.any(Array), false);
    vi.stubEnv("M365_NO_INTERACTIVE", "");
    vi.stubEnv("M365_ENABLE_INTERACTIVE_APPROVAL", "");
    await auth.getTokenForScope(["extra-scope"]);
    expect(mocks.getToken).toHaveBeenLastCalledWith(["extra-scope"], false);
  });

  it("rejects permission access without a configured expected account", async () => {
    const auth = await import("./auth.js");
    await expect(auth.withProfileBrowser(async () => 1)).rejects.toThrow("expected email");
    expect(mocks.browser).not.toHaveBeenCalled();
  });

  it("does not fall back to browser credentials after a WAM failure", async () => {
    mocks.getToken.mockRejectedValue(new Error("530084"));
    const auth = await import("./auth.js");
    await expect(auth.getToken()).rejects.toThrow("530084");
    mocks.getToken.mockResolvedValue(null);
    await expect(auth.getToken()).rejects.toThrow("Browser fallback is disabled");
  });
});

describe("persistent browser permission lease", () => {
  beforeEach(() => { vi.stubEnv("M365_AUTH_MODE", ""); });
  it("waits for the first operation to close before opening the next context", async () => {
    mocks.secretsExist = true;
    mocks.readSecrets.mockReturnValue(JSON.stringify({ email: "user@example.com", password: "secret" }));
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const close = vi.fn(async () => {});
    const account = { click: vi.fn(async () => {}), first() { return this; } };
    const identity = { waitFor: vi.fn(async () => {}), first() { return this; } };
    const page = {
      goto: vi.fn(async () => {}), url: () => "https://copilot.cloud.microsoft/home", keyboard: { press: vi.fn(async () => {}) }, getByTestId: vi.fn(), addLocatorHandler: vi.fn(async () => {}),
      getByRole: vi.fn(() => account), getByText: vi.fn(() => identity),
    };
    mocks.browser.mockImplementation(async () => ({
      pages: () => [page], addInitScript: vi.fn(async () => {}), close,
    }));
    const auth = await import("./auth.js");
    expect(new URL(page.url()).hostname).toBe("copilot.cloud.microsoft");
    let entered = false;
    const first = auth.withProfileBrowser(async (_page, email) => {
      entered = true;
      expect(email).toBe("user@example.com");
      await hold;
      return 1;
    });
    const second = auth.withProfileBrowser(async () => 2);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(mocks.browser).toHaveBeenCalledTimes(1);
    } finally { release(); }
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(mocks.browser).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(page.getByTestId).toHaveBeenCalledWith("fre-modal-close-button");
    expect(page.addLocatorHandler).toHaveBeenCalledTimes(2);
    expect(mocks.browser.mock.calls[0][0]).toBe(mocks.browser.mock.calls[1][0]);
  });

  it("does not execute an operation when identity confirmation fails", async () => {
    mocks.secretsExist = true;
    mocks.readSecrets.mockReturnValue(JSON.stringify({ email: "user@example.com", password: "secret" }));
    const close = vi.fn(async () => {});
    mocks.browser.mockResolvedValue({
      pages: () => [{         goto: async () => {}, url: () => "https://copilot.cloud.microsoft/home", getByTestId: vi.fn(), addLocatorHandler: vi.fn(async () => {}),
        getByRole: () => ({ first: () => ({ click: async () => {} }) }),
        getByText: () => ({ first: () => ({ waitFor: async () => { throw new Error("not visible"); } }) }),
      }],
      addInitScript: async () => {}, close,
    });
    const auth = await import("./auth.js");
    const operation = vi.fn();
    await expect(auth.withProfileBrowser(operation)).rejects.toThrow("not visible");
    expect(operation).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});
