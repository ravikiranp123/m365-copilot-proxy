import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentAccount,
  DAILY_TURN_LIMIT_KEY,
  notePriorityAccessExhausted,
  profileAccount,
  resetPriorityAccessState,
  runInAccount,
  type PriorityAccessExhaustion,
} from "@m365-copilot/core";
import {
  ProfileRegistry,
  loadProfilesConfig,
  saveProfilesConfig,
  withProfile,
  type ProfilesConfig,
} from "./profile-registry.js";

let dir: string;
let profilesPath: string;
const convPath = () => join(dir, "conversations.json");

function writeConfig(config: ProfilesConfig): void {
  writeFileSync(profilesPath, JSON.stringify(config));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "profile-registry-"));
  profilesPath = join(dir, "profiles.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ProfileRegistry routing", () => {
  it("assigns the default profile and pins it, sticky across a reload/restart", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const routed = reg.resolve("conv-1", "claude-opus-4.8");
    expect(routed.name).toBe("ato");
    expect(routed.model).toBe("claude-opus-4.8");
    expect(routed.scope.name).toBe("ato");
    // Persisted and sticky: a fresh registry (restart) keeps the pin.
    const reg2 = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg2.resolve("conv-1", "claude-opus-4.8").name).toBe("ato");
    expect(JSON.parse(readFileSync(convPath(), "utf-8"))).toEqual({ "conv-1": "ato" });
  });

  it("an explicit <profile>/<model> prefix wins and pins the conversation", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const routed = reg.resolve("conv-2", "beta/claude-opus-4.8");
    expect(routed.name).toBe("beta");
    expect(routed.model).toBe("claude-opus-4.8");
    // The conversation is now pinned to beta even for a bare model id.
    expect(reg.resolve("conv-2", "claude-opus-4.8").name).toBe("beta");
  });

  it("an unlisted model prefix is a plain model id, not a profile override", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const routed = reg.resolve("conv-prefix", "openai/gpt-5");
    // "openai" is not a listed profile: routed to the default, model untouched,
    // and the conversation is pinned to the default rather than to "openai".
    expect(routed.name).toBe("ato");
    expect(routed.model).toBe("openai/gpt-5");
    expect(routed.scope.name).toBe("ato");
    expect(reg.pinnedProfile("conv-prefix")).toBe("ato");
  });

  it("a disabled profile gets no new conversations", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: false }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    // Default disabled → first enabled profile.
    expect(reg.resolve("conv-3", "m").name).toBe("beta");
  });

  it("move-on-exhaustion can choose another enabled profile via pick and re-pins", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("conv-4", "m").name).toBe("ato");
    const moved = reg.resolve("conv-4", "m", (cands) => cands.find((c) => c !== "ato"));
    expect(moved.name).toBe("beta");
    expect(reg.pinnedProfile("conv-4")).toBe("beta");
  });

  it("reloads profiles.json when it changes on disk", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("conv-5", "m").name).toBe("ato");
    // Add + default a new profile; bump mtime far enough to be observable.
    const future = Date.now() / 1000 + 10;
    writeConfig({ default: "beta", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    utimesSync(profilesPath, future, future);
    expect(reg.resolve("conv-6", "m").name).toBe("beta");
  });

  it("carries a profile's native agent id into the account scope", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: "T_x.copilotHarnessAgent" } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("conv-7", "m").scope.nativeMcpAgentId).toBe("T_x.copilotHarnessAgent");
  });
});

describe("move on exhausted budget", () => {
  const wall = (): PriorityAccessExhaustion => ({ window: "day", resetsAt: new Date("2099-01-01T00:00:00Z"), message: "out", scope: "account" });
  const exhaust = (name: string) =>
    runInAccount(profileAccount(name), () => notePriorityAccessExhausted(DAILY_TURN_LIMIT_KEY, wall()));

  afterEach(() => resetPriorityAccessState());

  it("moves off a walled profile to one with budget and re-pins", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    exhaust("ato");
    const routed = reg.resolveWithBudget("conv-m", "claude-opus-4.8");
    expect(routed.name).toBe("beta");
    expect(routed.model).toBe("claude-opus-4.8");
    expect(reg.pinnedProfile("conv-m")).toBe("beta");
  });

  it("keeps the intended profile while it has budget", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    exhaust("beta");
    expect(reg.resolveWithBudget("conv-m2", "m").name).toBe("ato");
  });

  it("stays put (handler 429s) when no profile has budget", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    exhaust("ato");
    exhaust("beta");
    expect(reg.resolveWithBudget("conv-m3", "m").name).toBe("ato");
  });

  it("does not move a conversation whose native call is parked on the pinned profile", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    exhaust("ato");
    // A parked native call holds the conversation on ato even though beta has budget.
    expect(reg.resolveWithBudget("conv-park", "claude-opus-4.8", () => true).name).toBe("ato");
    expect(reg.pinnedProfile("conv-park")).toBe("ato");
    // Control: with nothing parked the same setup moves to beta.
    expect(reg.resolveWithBudget("conv-park2", "claude-opus-4.8", () => false).name).toBe("beta");
  });

  it("never moves an explicit <profile>/ prefix", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    exhaust("beta");
    expect(reg.resolveWithBudget("conv-m4", "beta/m").name).toBe("beta");
  });
});

describe("withProfile hook", () => {
  it("is a transparent pass-through with no registry", () => {
    const body = { model: "a/claude" };
    let ran = false;
    const out = withProfile(null, "k", body, () => {
      ran = true;
      return 42;
    });
    expect(out).toBe(42);
    expect(ran).toBe(true);
    expect(body.model).toBe("a/claude"); // untouched
  });

  it("strips the prefix from body.model and runs inside the profile scope", async () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const body = { model: "beta/claude-opus-4.8" };
    const seen = withProfile(reg, "conv-8", body, () => currentAccount().name);
    expect(seen).toBe("beta");
    expect(body.model).toBe("claude-opus-4.8");
  });
});

describe("profiles config IO", () => {
  it("round-trips, normalises a missing enabled to true and trims agent ids", () => {
    saveProfilesConfig(profilesPath, { default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: " a " } } });
    const loaded = loadProfilesConfig(profilesPath);
    expect(loaded).toEqual({ default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: "a" } } });
  });

  it("returns a normalised empty config for a missing file", () => {
    expect(loadProfilesConfig(join(dir, "nope.json"))).toEqual({ default: "default", profiles: {} });
  });
});
