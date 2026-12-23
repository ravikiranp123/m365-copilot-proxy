import { describe, expect, it, vi } from "vitest";

// The native runner attaches the serving profile's own native agent id, falling
// back to the host's env/pool default. The CopilotSession is faked so no WS is
// opened; its constructor records the agentId it was built with.
const wire = vi.hoisted(() => ({ agentIds: [] as Array<string | undefined> }));

vi.mock("./session.js", () => ({
  CopilotSession: class {
    turnCount = 0;
    constructor(opts: { agentId?: string }) {
      wire.agentIds.push(opts.agentId);
    }
    chat() {
      return Promise.resolve({ fullText: "ok" });
    }
  },
}));

const { NativeRunner } = await import("./native-run.js");
const { profileAccount, runInAccount } = await import("./account-scope.js");

function runner(hostAgentId: string | undefined) {
  return new NativeRunner({
    nativeMcpAgentId: hostAgentId,
    sessionId: "s",
    conversationId: "c",
    temporaryChat: true,
    resolveToken: async () => "tok",
  });
}

describe("NativeRunner native agent id", () => {
  it("attaches the serving profile's own native agent id", async () => {
    wire.agentIds = [];
    await runInAccount(
      profileAccount("p", { nativeMcpAgentId: "AGENT-P" }),
      () => runner("ENV-DEFAULT").run("hi", "claude-opus-4.8"),
    );
    expect(wire.agentIds).toEqual(["AGENT-P"]);
  });

  it("falls back to the host env/pool default when the profile has none", async () => {
    wire.agentIds = [];
    await runInAccount(
      profileAccount("q"),
      () => runner("ENV-DEFAULT").run("hi", "claude-opus-4.8"),
    );
    expect(wire.agentIds).toEqual(["ENV-DEFAULT"]);
  });
});
