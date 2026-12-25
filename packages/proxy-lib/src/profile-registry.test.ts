import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  PRIORITY_ACCESS_EXHAUSTED_HEADER,
  ProfileRegistry,
  TOOL_PROFILE_BUSY_TYPE,
  loadProfilesConfig,
  nativeToolProfile,
  saveProfilesConfig,
  withProfile,
  type ProfilesConfig,
} from "./profile-registry.js";
import { ToolBindings, currentToolRoute, noneFreeMode, toolBindingsFile } from "./tool-bindings.js";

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
    expect(JSON.parse(readFileSync(convPath(), "utf-8"))).toEqual({ "conv-1": { profile: "ato", at: expect.any(String) } });
  });

  it("reads old-format pins, records each pin's last request, and drops pins idle past the TTL", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    writeFileSync(convPath(), JSON.stringify({
      old: "beta",
      stale: { profile: "beta", at: iso(now - 25 * 3_600_000) },
      fresh: { profile: "beta", at: iso(now - 3_600_000) },
    }));
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("old", "m").name).toBe("beta");
    // A new pin writes the map; the 25 h idle pin is past the 24 h TTL and goes.
    reg.resolve("new", "m");
    const saved = JSON.parse(readFileSync(convPath(), "utf-8")) as Record<string, { profile: string; at: string }>;
    expect(Object.keys(saved).sort()).toEqual(["fresh", "new", "old"]);
    expect(saved.old.profile).toBe("beta");
    expect(Date.parse(saved.old.at)).toBeGreaterThanOrEqual(now);
    expect(reg.pinnedProfile("stale")).toBeUndefined();
    // Touching an existing pin within a minute of the last write doesn't rewrite.
    const before = readFileSync(convPath(), "utf-8");
    reg.resolve("fresh", "m");
    expect(readFileSync(convPath(), "utf-8")).toBe(before);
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

  it("ignores a pin to a profile no longer in profiles.json and reassigns", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("conv-rm", "m").name).toBe("ato");
    reg.pin("conv-rm", "beta");
    // Remove beta from profiles.json (CLI rm); bump mtime so it reloads.
    const future = Date.now() / 1000 + 10;
    writeConfig({ default: "ato", profiles: { ato: { enabled: true } } });
    utimesSync(profilesPath, future, future);
    // The pin to the removed beta is ignored: it reassigns to ato and re-pins.
    expect(reg.resolve("conv-rm", "m").name).toBe("ato");
    expect(reg.pinnedProfile("conv-rm")).toBe("ato");
  });

  it("reloads conversations.json when it changes on disk (a CLI rm's pins stay gone)", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    reg.pin("conv-c1", "beta");
    expect(reg.pinnedProfile("conv-c1")).toBe("beta");
    // An external writer (the CLI) drops the pin and bumps the mtime.
    const future = Date.now() / 1000 + 10;
    writeFileSync(convPath(), JSON.stringify({}));
    utimesSync(convPath(), future, future);
    // The next resolve reloads conversations.json: the dropped pin does not come back.
    reg.resolve("conv-other", "m");
    expect(reg.pinnedProfile("conv-c1")).toBeUndefined();
  });

  it("carries a profile's native agent id into the account scope", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: "T_x.copilotHarnessAgent" } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.resolve("conv-7", "m").scope.nativeMcpAgentId).toBe("T_x.copilotHarnessAgent");
  });
});

describe("ProfileRegistry.bootScope (startup auth selection)", () => {
  it("is the configured default profile's scope when it is enabled", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: "T_x.agent" }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const boot = reg.bootScope();
    expect(boot.name).toBe("ato");
    // It is the profile's own account scope, carrying its native agent id.
    expect(boot.nativeMcpAgentId).toBe("T_x.agent");
  });

  it("falls back to the first enabled profile when the default is disabled", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: false }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.bootScope().name).toBe("beta");
  });

  it("is the default profile name when profiles.json lists nothing enabled", () => {
    writeConfig({ default: "ato", profiles: {} });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    expect(reg.bootScope().name).toBe("ato");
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

describe("withProfile replays a refused turn on another profile", () => {
  const wall = (): PriorityAccessExhaustion => ({ window: "day", resetsAt: new Date("2099-01-01T00:00:00Z"), message: "out", scope: "account" });
  afterEach(() => resetPriorityAccessState());

  /** fn: refuses (and records the wall) while in `walledName`'s scope, serving a
   *  header-marked 429; serves 200 anywhere else. Records the profiles it ran in. */
  function refusingOn(walledName: string, ran: string[]) {
    return async () => {
      const name = currentAccount().name;
      ran.push(name);
      if (name === walledName) {
        runInAccount(profileAccount(walledName), () => notePriorityAccessExhausted(DAILY_TURN_LIMIT_KEY, wall()));
        return new Response("{}", { status: 429, headers: { [PRIORITY_ACCESS_EXHAUSTED_HEADER]: "account" } });
      }
      return new Response("{}", { status: 200 });
    };
  }

  it("re-resolves after the wall is recorded and replays on a profile with budget", async () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const ran: string[] = [];
    const body = { model: "claude-opus-4.8" };
    const res = await withProfile(reg, "conv-r", body, refusingOn("ato", ran));
    expect(res.status).toBe(200);
    expect(ran).toEqual(["ato", "beta"]); // refused on ato, replayed on beta
    expect(reg.pinnedProfile("conv-r")).toBe("beta");
  });

  it("returns the 429 when a native call is parked (never moves a parked turn)", async () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const ran: string[] = [];
    const res = await withProfile(reg, "conv-r2", { model: "claude-opus-4.8" }, refusingOn("ato", ran), { isNativeCallParked: () => true });
    expect(res.status).toBe(429);
    expect(ran).toEqual(["ato"]);
  });

  it("does not replay an explicit <profile>/ prefix", async () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    const ran: string[] = [];
    const res = await withProfile(reg, "conv-r3", { model: "ato/claude-opus-4.8" }, refusingOn("ato", ran));
    expect(res.status).toBe(429);
    expect(ran).toEqual(["ato"]);
  });

  it("returns the 429 when no other profile has budget", async () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = new ProfileRegistry({ profilesFile: profilesPath });
    // beta already walled, ato walls itself on refusal → nowhere to replay.
    runInAccount(profileAccount("beta"), () => notePriorityAccessExhausted(DAILY_TURN_LIMIT_KEY, wall()));
    const ran: string[] = [];
    const res = await withProfile(reg, "conv-r4", { model: "claude-opus-4.8" }, refusingOn("ato", ran));
    expect(res.status).toBe(429);
    expect(ran).toEqual(["ato"]);
  });
});

describe("withProfile routes native tool requests by tool profile", () => {
  const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object", properties: { path: { type: "string" } } } } });
  const omp = () => ({ model: "claude-opus-4.8", tools: [tool("read")] });
  const hermes = () => ({ model: "claude-opus-4.8", tools: [tool("read_file")] });
  const serve = () => ({ profile: currentAccount().name, route: currentToolRoute() });
  let clock: number;
  const registry = () => new ProfileRegistry({
    profilesFile: profilesPath,
    toolBindings: new ToolBindings({ file: toolBindingsFile(profilesPath), idleMs: 300_000, now: () => clock }),
  });
  const agents = { ato: { enabled: true, nativeMcpAgentId: "agent" }, beta: { enabled: true, nativeMcpAgentId: "agent" } };

  beforeEach(() => {
    clock = 1_000_000;
    vi.stubEnv("M365_NATIVE_MCP_AGENT_ID", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("puts two harnesses on different profiles and keeps each on its own", () => {
    writeConfig({ default: "ato", profiles: agents });
    const reg = registry();
    expect(withProfile(reg, "omp-1", omp(), serve)).toMatchObject({ profile: "ato", route: { profile: "ato" } });
    expect(withProfile(reg, "hermes-1", hermes(), serve).profile).toBe("beta");
    expect(withProfile(reg, "omp-1", omp(), serve).profile).toBe("ato");
    // A second omp conversation shares omp's profile, not Hermes's.
    expect(withProfile(reg, "omp-2", omp(), serve).profile).toBe("ato");
    expect(withProfile(reg, "hermes-1", hermes(), serve).profile).toBe("beta");
  });

  it("moves a conversation whose profile was freed and taken by another tool profile", () => {
    writeConfig({ default: "ato", profiles: agents });
    const reg = registry();
    const ompTp = withProfile(reg, "omp-1", omp(), serve).route?.toolProfile;
    withProfile(reg, "hermes-1", hermes(), serve);
    // Both idle 5 min and are freed; a third tool list takes ato.
    clock += 300_000;
    const codex = { model: "claude-opus-4.8", tools: [tool("shell")] };
    expect(withProfile(reg, "codex-1", codex, serve).profile).toBe("ato");
    // omp comes back pinned to ato, now codex's: it moves to the free beta and is re-pinned.
    expect(withProfile(reg, "omp-1", omp(), serve).profile).toBe("beta");
    expect(reg.pinnedProfile("omp-1")).toBe("beta");
    expect(reg.toolBindings.binding("beta")?.toolProfile).toBe(ompTp);
    // Hermes, pinned to beta, now finds nothing free: it stays on its pin, with a notice.
    expect(withProfile(reg, "hermes-1", hermes(), serve)).toMatchObject({ profile: "beta", route: { notice: expect.stringMatching(/No profile is free/) } });
  });

  describe("with no free profile (M365_TOOL_PROFILE_NONE_FREE)", () => {
    const one = { ato: { enabled: true, nativeMcpAgentId: "agent" } };
    // Real clock: the wait loop and the bindings must agree on time.
    const realRegistry = (idleMs: number) => new ProfileRegistry({
      profilesFile: profilesPath,
      toolBindings: new ToolBindings({ file: toolBindingsFile(profilesPath), idleMs }),
    });
    const servedOn = () => vi.fn(async () => new Response(JSON.stringify({ profile: currentAccount().name, route: currentToolRoute() })));

    it("defaults to share: today's routing, the turn runs on the other harness's profile with a notice", () => {
      expect(noneFreeMode({})).toBe("share");
      expect(noneFreeMode({ M365_TOOL_PROFILE_NONE_FREE: "Wait" })).toBe("wait");
      writeConfig({ default: "ato", profiles: one });
      const reg = registry();
      withProfile(reg, "omp-1", omp(), serve);
      expect(withProfile(reg, "hermes-1", hermes(), serve)).toMatchObject({ profile: "ato", route: { notice: expect.stringMatching(/may see them/) } });
    });

    it("wait: never runs the turn on a profile bound to another tool list; 429 with Retry-After when none frees", async () => {
      vi.stubEnv("M365_TOOL_PROFILE_NONE_FREE", "wait");
      vi.stubEnv("M365_TOOL_PROFILE_WAIT_MS", "60");
      vi.stubEnv("M365_TOOL_PROFILE_POLL_MS", "10");
      writeConfig({ default: "ato", profiles: one });
      const reg = realRegistry(300_000);
      const omp1 = servedOn();
      const ompTp = ((await ((await withProfile(reg, "omp-1", omp(), omp1)) as Response).json()) as { route: { toolProfile: string } }).route.toolProfile;
      expect(omp1).toHaveBeenCalledTimes(1);
      const hermes1 = servedOn();
      const res = (await withProfile(reg, "hermes-1", hermes(), hermes1)) as Response;
      expect(hermes1).not.toHaveBeenCalled();
      expect(res.status).toBe(429);
      expect((await res.json()).error.type).toBe(TOOL_PROFILE_BUSY_TYPE);
      // ato's binding idles out 300 s after omp's request: Retry-After says so.
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(290);
      // Hermes was neither pinned nor bound, and omp keeps its profile.
      expect(reg.pinnedProfile("hermes-1")).toBeUndefined();
      expect(reg.toolBindings.binding("ato")?.toolProfile).toBe(ompTp);
      expect(await ((await withProfile(reg, "omp-1", omp(), servedOn())) as Response).json()).toMatchObject({ profile: "ato" });
    });

    it("wait: runs the turn once the other harness's binding idles out, on its own binding", async () => {
      vi.stubEnv("M365_TOOL_PROFILE_NONE_FREE", "wait");
      vi.stubEnv("M365_TOOL_PROFILE_WAIT_MS", "2000");
      vi.stubEnv("M365_TOOL_PROFILE_POLL_MS", "10");
      writeConfig({ default: "ato", profiles: one });
      const reg = realRegistry(80);
      const ompTp = ((await (await withProfile(reg, "omp-1", omp(), servedOn()) as Response).json()) as { route: { toolProfile: string } }).route.toolProfile;
      const hermes1 = servedOn();
      const started = Date.now();
      const body = await ((await withProfile(reg, "hermes-1", hermes(), hermes1)) as Response).json();
      expect(Date.now() - started).toBeGreaterThanOrEqual(60);
      expect(hermes1).toHaveBeenCalledTimes(1);
      expect(body).toMatchObject({ profile: "ato", route: { profile: "ato" } });
      expect(body.route.notice).toBeUndefined();
      expect(body.route.toolProfile).not.toBe(ompTp);
      expect(reg.toolBindings.binding("ato")?.toolProfile).toBe(body.route.toolProfile);
    });

    it("wait: keeps a held native call where it is (a parked call is continued, not re-routed)", async () => {
      vi.stubEnv("M365_TOOL_PROFILE_NONE_FREE", "wait");
      vi.stubEnv("M365_TOOL_PROFILE_WAIT_MS", "5000");
      writeConfig({ default: "ato", profiles: one });
      const reg = realRegistry(300_000);
      await withProfile(reg, "omp-1", omp(), servedOn());
      const started = Date.now();
      const res = (await withProfile(reg, "hermes-1", hermes(), servedOn(), { isNativeCallParked: () => true })) as Response;
      expect(Date.now() - started).toBeLessThan(1000);
      expect(res.status).toBe(200);
    });
  });

  describe("a request without a model (the Responses and Messages schemas make it optional)", () => {
    const bare = () => ({ model: undefined, tools: [tool("read")] });

    it("routes as the default chat model and leaves the body's model unset", () => {
      writeConfig({ default: "ato", profiles: agents });
      const reg = registry();
      expect(nativeToolProfile(reg, bare())).toBe(nativeToolProfile(reg, { ...bare(), model: "gpt-5.5-think-deeper" }));
      expect(nativeToolProfile(reg, bare())).not.toBeNull();
      const body = bare();
      expect(withProfile(reg, "bare-1", body, serve)).toMatchObject({ profile: "ato", route: { profile: "ato" } });
      expect(body.model).toBeUndefined();
    });

    it("wait mode: routes it to its own profile", async () => {
      vi.stubEnv("M365_TOOL_PROFILE_NONE_FREE", "wait");
      writeConfig({ default: "ato", profiles: agents });
      const reg = registry();
      const body = bare();
      const res = (await withProfile(reg, "bare-2", body, async () => new Response(JSON.stringify(serve())))) as Response;
      expect(await res.json()).toMatchObject({ profile: "ato", route: { profile: "ato" } });
      expect(body.model).toBeUndefined();
    });
  });

  it("leaves prompt-emulated, toolless and tool_choice none requests on today's routing", () => {
    writeConfig({ default: "ato", profiles: { ato: { enabled: true }, beta: { enabled: true } } });
    const reg = registry();
    expect(withProfile(reg, "omp-1", omp(), serve)).toEqual({ profile: "ato", route: undefined });
    expect(withProfile(reg, "hermes-1", hermes(), serve).profile).toBe("ato");
    writeConfig({ default: "ato", profiles: agents });
    expect(withProfile(reg, "plain", { model: "claude-opus-4.8" }, serve).route).toBeUndefined();
    expect(withProfile(reg, "none", { ...hermes(), tool_choice: "none" }, serve).route).toBeUndefined();
    expect(reg.toolBindings.binding("ato")).toBeUndefined();
  });

  it("skips a profile without budget and doesn't bind it", () => {
    writeConfig({ default: "ato", profiles: agents });
    const reg = registry();
    runInAccount(profileAccount("ato"), () =>
      notePriorityAccessExhausted(DAILY_TURN_LIMIT_KEY, { window: "day", resetsAt: new Date("2099-01-01T00:00:00Z"), message: "out", scope: "account" }));
    try {
      expect(withProfile(reg, "omp-1", omp(), serve).profile).toBe("beta");
      expect(reg.toolBindings.binding("ato")).toBeUndefined();
    } finally {
      resetPriorityAccessState();
    }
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
