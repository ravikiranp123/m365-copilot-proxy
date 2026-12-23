import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nativeTurnRouting } from "./native-request.js";
import { profileAccount, runInAccount } from "./account-scope.js";

// The env keys that steer routing; saved and cleared per test so one test's
// transport/agent can't leak into the next.
const ENV_KEYS = ["M365_TRANSPORT", "M365_NATIVE_MCP_AGENT_ID", "M365_SCENARIO", "M365_LICENSE_TYPE", "M365_WORK_IQ"] as const;
const AGENT = "T_guid.copilotHarnessAgent";

describe("nativeTurnRouting", () => {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const k of ENV_KEYS) saved.set(k, process.env[k]);
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // The bug: Opus 4.8 is the included (unmetered) model, but under
  // M365_TRANSPORT=streamhub an agent-less turn (a tool-less chat, a title or a
  // side-channel turn) fell to getTurnRouting -> getStreamHubScenario ->
  // `officeweb`, which selects Opus 5.5 and meters it (a 429 when its budget is
  // gone). With a native agent configured for the account, such a turn must
  // route by the model's own scenario instead.
  it("routes an agent-less included-Opus turn by the model's scenario when a native agent is configured (streamhub)", () => {
    process.env.M365_TRANSPORT = "streamhub";
    process.env.M365_NATIVE_MCP_AGENT_ID = AGENT;
    const r = nativeTurnRouting("claude-opus-4.8", undefined, false);
    expect(r.nativeMcpAgent).toBe(false);
    expect(r.transport).toBe("streamhub");
    expect(r.scenario).toBe("OfficeWebIncludedCopilot");
    expect(r.licenseType).toBe("Starter");
  });

  // claude-auto is unmetered Opus 5.5 only over StreamHub: over Chathub's paid
  // scenario it spends Opus's budget, on the included one it is GPT 5.5 (§62, §72).
  it("keeps claude-auto on StreamHub's paid scenario under a Chathub transport when a native agent is configured", () => {
    process.env.M365_NATIVE_MCP_AGENT_ID = AGENT;
    const r = nativeTurnRouting("claude-auto", undefined, false);
    expect(r.transport).toBe("streamhub");
    expect(r.scenario).toBe("OfficeWebPaidCopilot");
    expect(r.licenseType).toBe("Premium");
  });

  it("keeps a paid Opus (5.5) turn on the paid scenario even when a native agent is configured", () => {
    process.env.M365_TRANSPORT = "streamhub";
    process.env.M365_NATIVE_MCP_AGENT_ID = AGENT;
    const r = nativeTurnRouting("claude-opus-5.5", undefined, false);
    expect(r.scenario).toBe("OfficeWebPaidCopilot");
    expect(r.licenseType).toBe("Premium");
  });

  it("is unchanged (StreamHub's paid officeweb) for an agent-less Opus 4.8 turn when no native agent is configured", () => {
    process.env.M365_TRANSPORT = "streamhub";
    // M365_NATIVE_MCP_AGENT_ID unset: native mode is not configured.
    const r = nativeTurnRouting("claude-opus-4.8", undefined, false);
    expect(r.transport).toBe("streamhub");
    expect(r.scenario).toBe("officeweb"); // getStreamHubScenario, Work IQ on
    expect(r.licenseType).toBe("Premium");
  });

  it("routes by the model's scenario when the agent is attached this turn (native path unchanged)", () => {
    process.env.M365_TRANSPORT = "streamhub";
    process.env.M365_NATIVE_MCP_AGENT_ID = AGENT;
    const r = nativeTurnRouting("claude-opus-4.8", AGENT, true);
    expect(r.nativeMcpAgent).toBe(true);
    expect(r.scenario).toBe("OfficeWebIncludedCopilot");
    expect(r.licenseType).toBe("Starter");
  });

  // A profile whose native agent id is only in profiles.json (not the env) must
  // also keep Opus 4.8 on the included scenario: nativeMcpConfigured reads
  // currentAccount().nativeMcpAgentId, so the profile scope's agent counts.
  it("routes an agent-less Opus 4.8 turn by the included scenario when the account scope carries the agent id (env unset)", () => {
    process.env.M365_TRANSPORT = "streamhub";
    // M365_NATIVE_MCP_AGENT_ID is unset (cleared in beforeEach); the agent comes
    // only from the profile's account scope.
    const scope = profileAccount("tu10", { nativeMcpAgentId: AGENT });
    const r = runInAccount(scope, () => nativeTurnRouting("claude-opus-4.8", undefined, false));
    expect(r.transport).toBe("streamhub");
    expect(r.scenario).toBe("OfficeWebIncludedCopilot");
    expect(r.licenseType).toBe("Starter");
  });

  it("leaves routing unchanged when no agent is in the env or the account scope", () => {
    process.env.M365_TRANSPORT = "streamhub";
    const scope = profileAccount("noagent"); // no nativeMcpAgentId
    const r = runInAccount(scope, () => nativeTurnRouting("claude-opus-4.8", undefined, false));
    expect(r.scenario).toBe("officeweb"); // getStreamHubScenario, as before
    expect(r.licenseType).toBe("Premium");
  });
});
