import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ModelSession.nativeMcp must follow the native-agent precedence the runner uses:
// the serving profile's own agent id > the global M365_NATIVE_MCP_AGENT_ID > none.
// So a profile whose agent id lives only in profiles.json still reports native
// while serving, even though the pool built the session without an env id.

// Keep ~/.config untouched: profile accounts create their dirs under a temp
// config dir, not the real one.
const configDir = mkdtempSync(join(tmpdir(), "m365-native-getter-"));
process.env.M365_CONFIG_DIR = configDir;
delete process.env.M365_NATIVE_MCP_AGENT_ID;

// The getter never opens a WebSocket, but the CopilotSession is faked so a
// construction never reaches the network. (Test boundary: the mock must load
// after the env is set, hence the dynamic imports below.)
vi.mock("./session.js", () => ({
  CopilotSession: class {
    turnCount = 0;
  },
}));

const { ModelSession } = await import("./model.js");
const { profileAccount, runInAccount } = await import("./account-scope.js");

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true });
  delete process.env.M365_CONFIG_DIR;
});

const AGENT_P = "T_profile.copilotHarnessAgent";
const AGENT_ENV = "T_env.copilotHarnessAgent";

function session(nativeMcpAgentId?: string) {
  return new ModelSession({ useAgent: false, getToken: async () => "tok", nativeMcpAgentId });
}

describe("ModelSession.nativeMcp — profile override > global env > none", () => {
  it("is native inside a profile scope whose account carries an agent id (env unset)", () => {
    const s = session(); // pool built it with no env agent id
    expect(s.nativeMcp).toBe(false); // outside any scope, nothing configured
    const scope = profileAccount("getter_profile", { nativeMcpAgentId: AGENT_P });
    expect(runInAccount(scope, () => s.nativeMcp)).toBe(true);
  });

  it("is non-native for a profile without an agent id when the env has none", () => {
    const s = session();
    const scope = profileAccount("getter_noid");
    expect(runInAccount(scope, () => s.nativeMcp)).toBe(false);
  });

  it("falls back to the global env agent id for a profile without its own", () => {
    const s = session(AGENT_ENV); // pool carried the env id onto the session
    expect(s.nativeMcp).toBe(true); // env id applies outside any profile
    expect(runInAccount(profileAccount("getter_fallback"), () => s.nativeMcp)).toBe(true);
  });

  it("a profile's own agent id takes precedence over a different env id", () => {
    const s = session(AGENT_ENV);
    const scope = profileAccount("getter_override", { nativeMcpAgentId: AGENT_P });
    expect(runInAccount(scope, () => s.nativeMcp)).toBe(true);
  });
});
