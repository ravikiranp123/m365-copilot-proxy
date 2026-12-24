import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolBindings, toolProfileIdleMs, type ToolRouteRequest } from "./tool-bindings.js";

let dir: string;
let file: string;
let clock: number;
const IDLE = 300_000;
const make = (onEvict?: (p: string) => void) => new ToolBindings({ file, idleMs: IDLE, now: () => clock, onEvict });
const req = (toolProfile: string, over: Partial<ToolRouteRequest> = {}): ToolRouteRequest => ({
  toolProfile,
  candidates: ["a", "b", "c"],
  load: () => 0,
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tool-bindings-"));
  file = join(dir, "tool-bindings.json");
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ToolBindings routing", () => {
  it("claims a free profile, then reuses it for the same tool profile and keeps another off it", () => {
    const tb = make();
    expect(tb.choose(req("tp_omp", { userAgent: "omp/1" }))).toEqual({ profile: "a", reason: "claimed" });
    expect(tb.choose(req("tp_omp"))).toEqual({ profile: "a", reason: "reused" });
    expect(tb.choose(req("tp_hermes"))).toEqual({ profile: "b", reason: "claimed" });
    expect(tb.binding("a")).toMatchObject({ toolProfile: "tp_omp", userAgent: "omp/1" });
  });

  it("keeps a conversation on its pinned profile while that profile is bound to its tool profile", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["b"] }));
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    // Both a and b are bound to tp_omp; a is less loaded, but the pin (b) wins.
    const load = (p: string) => (p === "a" ? 0 : 5);
    expect(tb.choose(req("tp_omp", { pinned: "b", load }))).toEqual({ profile: "b", reason: "bound" });
    // Without a pin the least loaded bound profile is reused.
    expect(tb.choose(req("tp_omp", { load }))).toEqual({ profile: "a", reason: "reused" });
  });

  it("moves a conversation whose pinned profile was rebound to another tool profile", () => {
    const tb = make();
    tb.choose(req("tp_hermes", { candidates: ["a"] }));
    expect(tb.choose(req("tp_omp", { pinned: "a" }))).toEqual({ profile: "b", reason: "claimed" });
  });

  it("claims the pinned profile first when it is free", () => {
    const tb = make();
    expect(tb.choose(req("tp_omp", { pinned: "c" }))).toEqual({ profile: "c", reason: "claimed" });
  });

  it("skips a pinned profile that fails today's checks", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    // a is out of budget: not a candidate, so the conversation goes to a free profile.
    expect(tb.choose(req("tp_omp", { pinned: "a", candidates: ["b", "c"] }))).toEqual({ profile: "b", reason: "claimed" });
  });

  it("returns null when every candidate is bound to another tool profile", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    tb.choose(req("tp_hermes", { candidates: ["b"] }));
    expect(tb.choose(req("tp_codex", { candidates: ["a", "b"] }))).toBeNull();
  });
});

describe("ToolBindings eviction", () => {
  it("frees a binding idle for the limit, so another tool profile can claim it", () => {
    const evicted: string[] = [];
    const tb = make((p) => evicted.push(p));
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    clock += IDLE - 1;
    expect(tb.choose(req("tp_hermes", { candidates: ["a"] }))).toBeNull();
    clock += 1;
    expect(tb.choose(req("tp_hermes", { candidates: ["a"] }))).toEqual({ profile: "a", reason: "claimed" });
    expect(evicted).toEqual(["a"]);
  });

  it("counts traffic for its own tool profile as activity, not another's", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    clock += IDLE - 1;
    expect(tb.touch("a", "tp_hermes")).toBe(false);
    expect(tb.touch("a", "tp_omp")).toBe(true);
    clock += IDLE - 1;
    expect(tb.evictIdle()).toEqual([]);
    clock += 1;
    expect(tb.evictIdle()).toEqual(["a"]);
  });

  it("never frees a binding with a tools/call in flight", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["a"] }));
    tb.callStarted("a", "tp_omp");
    clock += 10 * IDLE;
    expect(tb.evictIdle()).toEqual([]);
    tb.callEnded("a", "tp_omp");
    // Ending the call is traffic: the idle time counts from there.
    clock += IDLE - 1;
    expect(tb.evictIdle()).toEqual([]);
    clock += 1;
    expect(tb.evictIdle()).toEqual(["a"]);
  });

  it("keeps bindings across a restart, with no call in flight", () => {
    const tb = make();
    tb.choose(req("tp_omp", { candidates: ["a"], userAgent: "omp/1" }));
    tb.callStarted("a", "tp_omp");
    const saved = JSON.parse(readFileSync(file, "utf-8"));
    expect(saved.a).toMatchObject({ toolProfile: "tp_omp", userAgent: "omp/1", calls: 1 });
    const restarted = make();
    expect(restarted.binding("a")).toMatchObject({ toolProfile: "tp_omp", calls: 0 });
    expect(restarted.choose(req("tp_hermes", { candidates: ["a", "b"] }))).toEqual({ profile: "b", reason: "claimed" });
  });

  it("reads M365_TOOL_PROFILE_IDLE_MS, defaulting to 5 minutes in share mode", () => {
    expect(toolProfileIdleMs({})).toBe(300_000);
    expect(toolProfileIdleMs({ M365_TOOL_PROFILE_NONE_FREE: "share" })).toBe(300_000);
    expect(toolProfileIdleMs({ M365_TOOL_PROFILE_IDLE_MS: "60000" })).toBe(60_000);
    expect(toolProfileIdleMs({ M365_TOOL_PROFILE_IDLE_MS: "soon" })).toBe(300_000);
  });

  it("defaults to 60 minutes in wait mode; an explicit value still wins", () => {
    const wait = { M365_TOOL_PROFILE_NONE_FREE: "wait" };
    expect(toolProfileIdleMs(wait)).toBe(3_600_000);
    expect(toolProfileIdleMs({ ...wait, M365_TOOL_PROFILE_IDLE_MS: "soon" })).toBe(3_600_000);
    expect(toolProfileIdleMs({ ...wait, M365_TOOL_PROFILE_IDLE_MS: "60000" })).toBe(60_000);
    expect(toolProfileIdleMs({ ...wait, M365_TOOL_PROFILE_IDLE_MS: "0" })).toBe(0);
  });

  it("keeps a binding idle for 6 minutes in wait mode and frees it in share mode", () => {
    const after6Min = (env: Record<string, string>) => {
      const tb = new ToolBindings({ file, idleMs: toolProfileIdleMs(env), now: () => clock });
      tb.choose(req("tp_omp", { candidates: ["a"] }));
      clock += 6 * 60_000;
      return tb.evictIdle();
    };
    expect(after6Min({ M365_TOOL_PROFILE_NONE_FREE: "wait" })).toEqual([]);
    rmSync(file, { force: true });
    expect(after6Min({})).toEqual(["a"]);
  });
});
