// Offline parts of step 7b: the scope decision, the propagation-gap retry, and
// grantToolPermissions argument handling. The Playwright flow is verified live.
import { describe, expect, it, vi } from "vitest";
import {
  decidePermissionScope,
  grantToolPermissions,
  groupRowValue,
  retryPendingPermissions,
  wildcardRowValue,
  type PermissionResult,
} from "./tool-permissions.js";
import { isCopilotWebHost } from "./profile-browser.js";

describe("isCopilotWebHost", () => {
  it("is true only for a page on the signed-in Copilot web host", () => {
    expect(isCopilotWebHost("https://copilot.cloud.microsoft/home")).toBe(true);
    expect(isCopilotWebHost("https://copilot.cloud.microsoft/?fromcode=x")).toBe(true);
  });
  it("is false for the AAD login host, the unauth landing, and junk", () => {
    expect(isCopilotWebHost("https://login.microsoftonline.com/common/oauth2/nativeclient")).toBe(false);
    expect(isCopilotWebHost("https://m365.cloud.microsoft/chat")).toBe(false);
    expect(isCopilotWebHost("not a url")).toBe(false);
  });
});

describe("wildcardRowValue / groupRowValue", () => {
  // The live dialog on the ato dev agent: one `* (Copilot Harness)` row (the
  // label is named for the plugin, not "Workspace Tools").
  const liveRows = [{ label: "* (Copilot Harness)", value: "Always allow" }];
  it("reads the wildcard row by its * prefix, whatever the plugin name is", () => {
    expect(wildcardRowValue(liveRows)).toBe("Always allow");
    expect(wildcardRowValue([{ label: "* (Workspace Tools)", value: "Needs approval" }])).toBe("Needs approval");
    expect(wildcardRowValue([{ label: "read", value: "Always allow" }])).toBe("");
  });
  it("reads a group row only when the label is the plugin group name", () => {
    const rows = [
      { label: "Workspace Tools", value: "Always allow" },
      { label: "read", value: "Needs approval" },
    ];
    expect(groupRowValue(rows, ["read"])).toBe("Always allow");
    // When the only non-* rows are per-tool rows, there is no group row.
    expect(groupRowValue([{ label: "read", value: "Always allow" }], ["read"])).toBe("");
  });

  it("does NOT treat a lone granted per-tool row as a group grant when tools are unknown (F13)", () => {
    // tools=[] → perToolLabels empty; a per-tool row must not read as the group row.
    const rows = [{ label: "workspace_read", value: "Always allow" }];
    expect(groupRowValue(rows, [])).toBe("");
    expect(groupRowValue(rows)).toBe("");
    // A real group row still reads even with no perToolLabels.
    expect(groupRowValue([{ label: "workspace", value: "Always allow" }], [])).toBe("Always allow");
  });
});

describe("decidePermissionScope", () => {
  it("is wildcard when the * row is granted, over anything else", () => {
    expect(decidePermissionScope({ wildcardGranted: true, groupGranted: true, verifiedTools: [], allTools: ["read"] })).toBe("wildcard");
  });
  it("is group when only the group row is granted", () => {
    expect(decidePermissionScope({ wildcardGranted: false, groupGranted: true, verifiedTools: [], allTools: ["read"] })).toBe("group");
  });
  it("is tool when every per-tool row is granted and no wildcard/group row is", () => {
    expect(decidePermissionScope({ wildcardGranted: false, groupGranted: false, verifiedTools: ["read", "bash"], allTools: ["read", "bash"] })).toBe("tool");
  });
  it("is none when some tools are ungranted, or there are no tools", () => {
    expect(decidePermissionScope({ wildcardGranted: false, groupGranted: false, verifiedTools: ["read"], allTools: ["read", "bash"] })).toBe("none");
    expect(decidePermissionScope({ wildcardGranted: false, groupGranted: false, verifiedTools: [], allTools: [] })).toBe("none");
  });
});

const result = (over: Partial<PermissionResult> = {}): PermissionResult => ({
  agentName: "Copilot Harness Dev", user: "u", verified: [], pending: [], scope: "wildcard", before: [], after: [], ...over,
});

describe("retryPendingPermissions", () => {
  it("rejects invalid retry limits without running", async () => {
    const runner = vi.fn();
    await expect(retryPendingPermissions(runner as any, "a", [], { attempts: 0, delayMs: 10 })).rejects.toThrow(/retry limits/);
    expect(runner).not.toHaveBeenCalled();
  });
  it("returns on the first pass when nothing is pending", async () => {
    const runner = vi.fn(async () => result({ pending: [] }));
    const r = await retryPendingPermissions(runner, "a", [], { attempts: 4, delayMs: 0 });
    expect(r.attempts).toBe(1);
    expect(runner).toHaveBeenCalledTimes(1);
  });
  it("retries while pending, then returns the last result", async () => {
    let calls = 0;
    const runner = vi.fn(async () => (++calls < 3 ? result({ pending: ["read"], scope: "none" }) : result({ pending: [], verified: ["read"] })));
    const r = await retryPendingPermissions(runner, "a", [{ name: "read" }], { attempts: 4, delayMs: 0 });
    expect(r.attempts).toBe(3);
    expect(r.pending).toEqual([]);
  });
  it("stops retrying on an error even with pending tools", async () => {
    const runner = vi.fn(async () => result({ pending: ["read"], scope: "none", error: "login failed" }));
    const r = await retryPendingPermissions(runner, "a", [{ name: "read" }], { attempts: 4, delayMs: 0 });
    expect(r.attempts).toBe(1);
    expect(r.error).toBe("login failed");
  });
  it("gives up after the attempt cap with pending still set", async () => {
    const runner = vi.fn(async () => result({ pending: ["read"], scope: "none" }));
    const r = await retryPendingPermissions(runner, "a", [{ name: "read" }], { attempts: 2, delayMs: 0 });
    expect(r.attempts).toBe(2);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("retries a scope:none result with no pending (unknown tool list) until it grants (F14)", async () => {
    let calls = 0;
    const runner = vi.fn(async () => (++calls < 3 ? result({ pending: [], scope: "none" }) : result({ pending: [], scope: "wildcard" })));
    const r = await retryPendingPermissions(runner, "a", [], { attempts: 4, delayMs: 0 });
    expect(r.attempts).toBe(3);
    expect(r.scope).toBe("wildcard");
  });

  it("stops at the cap when scope stays none with no error", async () => {
    const runner = vi.fn(async () => result({ pending: [], scope: "none" }));
    const r = await retryPendingPermissions(runner, "a", [], { attempts: 2, delayMs: 0 });
    expect(r.attempts).toBe(2);
    expect(r.scope).toBe("none");
  });
});

describe("grantToolPermissions argument handling", () => {
  it("rejects a missing agent name without opening a browser", async () => {
    await expect(grantToolPermissions({ agentName: "" })).rejects.toThrow(/agentName/);
    await expect(grantToolPermissions({ agentName: "   " })).rejects.toThrow(/agentName/);
  });
});
