import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountScope } from "@m365-copilot/core";

const getToken = vi.hoisted(() => vi.fn<() => Promise<string>>());
const enabledBackends = vi.hoisted(() => vi.fn(() => ["chat"]));
const trackRuntimeConversations = vi.hoisted(() => vi.fn(async () => 0));
const validateNativeModels = vi.hoisted(() => vi.fn(() => {}));
const isNativeMcpEnabled = vi.hoisted(() => vi.fn(() => false));
const profileRegistryFromEnv = vi.hoisted(() => vi.fn<() => { bootScope(): AccountScope } | null>(() => null));

// runInAccount records the scope that is current while `fn` runs, so a test can
// prove getToken ran inside the intended profile scope rather than the root
// account. The real implementation is an AsyncLocalStorage; the sync stand-in is
// enough for the plugin, which awaits getToken() inside the callback.
const scopeStack = vi.hoisted(() => ({ current: null as AccountScope | null }));
const runInAccount = vi.hoisted(() =>
  vi.fn(<T>(scope: AccountScope, fn: () => T): T => {
    const prev = scopeStack.current;
    scopeStack.current = scope;
    try {
      return fn();
    } finally {
      scopeStack.current = prev;
    }
  }),
);

vi.mock("@m365-copilot/core", () => ({
  getToken,
  runInAccount,
  enabledBackends,
  trackRuntimeConversations,
  validateNativeModels,
}));
vi.mock("@m365-copilot/proxy-lib", () => ({ isNativeMcpEnabled, profileRegistryFromEnv, warmMetering: () => null }));

function scope(name: string): AccountScope {
  // The plugin only reads `.name` and hands the scope to runInAccount; a minimal
  // stand-in is enough here. The real path's selection is covered in
  // profile-registry.test.ts (ProfileRegistry.bootScope).
  return { name } as AccountScope;
}

describe("proxy startup auth plugin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enabledBackends.mockReturnValue(["chat"]);
    profileRegistryFromEnv.mockReturnValue(null);
    scopeStack.current = null;
    (globalThis as { defineNitroPlugin?: (fn: () => Promise<void>) => () => Promise<void> }).defineNitroPlugin =
      (fn) => fn;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints Authentication succeeded after getToken resolves (profiles off, unchanged)", async () => {
    const events: string[] = [];
    getToken.mockImplementation(async () => {
      events.push("getToken");
      return "tok";
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      events.push(`log:${String(msg)}`);
    });

    const { default: plugin } = await import("./plugins/auth");
    await plugin();

    expect(events).toEqual([
      "log:Authenticating...",
      "getToken",
      "log:Authentication succeeded",
    ]);
    expect(logSpy).toHaveBeenCalledWith("Authentication succeeded");
    // Profiles off: no registry, getToken runs on the default account (no scope).
    expect(runInAccount).not.toHaveBeenCalled();
  });

  it("does not print Authentication succeeded when getToken fails (profiles off)", async () => {
    getToken.mockRejectedValue(new Error("boom"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { default: plugin } = await import("./plugins/auth");
    await expect(plugin()).rejects.toThrow("boom");

    expect(logSpy).toHaveBeenCalledWith("Authenticating...");
    expect(logSpy).not.toHaveBeenCalledWith("Authentication succeeded");
    expect(errSpy).toHaveBeenCalledWith("Auth failed: boom");
  });

  it("authenticates inside the boot profile's scope with profiles on (no root creds needed)", async () => {
    const boot = scope("beta");
    profileRegistryFromEnv.mockReturnValue({ bootScope: () => boot, enabledProfiles: () => ["beta"] });
    let scopeAtGetToken: AccountScope | null = null;
    getToken.mockImplementation(async () => {
      // The scope current while getToken runs: the boot profile, not root.
      scopeAtGetToken = scopeStack.current;
      return "tok";
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const { default: plugin } = await import("./plugins/auth");
    await plugin();

    expect(runInAccount).toHaveBeenCalledTimes(1);
    expect(runInAccount.mock.calls[0][0]).toBe(boot);
    expect(scopeAtGetToken).toBe(boot);
    expect(logSpy).toHaveBeenCalledWith("Authenticating (profile beta)...");
    expect(logSpy).toHaveBeenCalledWith("Authentication succeeded");
  });

  it("names the boot profile in the failure message when startup auth fails", async () => {
    const boot = scope("beta");
    profileRegistryFromEnv.mockReturnValue({ bootScope: () => boot });
    getToken.mockRejectedValue(new Error("no cached account"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { default: plugin } = await import("./plugins/auth");
    await expect(plugin()).rejects.toThrow("no cached account");

    expect(errSpy).toHaveBeenCalledWith("Auth failed (profile beta): no cached account");
  });

  it("logs cleanup failures from trackRuntimeConversations without an unhandled rejection", async () => {
    enabledBackends.mockReturnValue(["chat", "cowork"]);
    getToken.mockResolvedValue("tok");
    trackRuntimeConversations.mockRejectedValue(new Error("ledger failed"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { default: plugin } = await import("./plugins/auth");
    await plugin();
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalledWith("Failed to clean up Cowork/Code conversations: ledger failed"));
    expect(logSpy).toHaveBeenCalledWith("Authentication succeeded");
  });
});
