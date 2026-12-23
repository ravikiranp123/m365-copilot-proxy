import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dashboardState, tailLog } from "./dashboard.js";
import { checkAccess } from "./access.js";

describe("tailLog", () => {
  it("keeps the last non-DEBUG lines and drops a line cut by the tail window", () => {
    const dir = mkdtempSync(join(tmpdir(), "dash-"));
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "debug.log");
    const lines = Array.from({ length: 50 }, (_, i) => `[t] [${i % 2 ? "DEBUG" : "INFO"}] [x] line ${i}`);
    writeFileSync(log, `${lines.join("\n")}\n`);
    expect(tailLog(log, 3)).toEqual(["[t] [INFO] [x] line 44", "[t] [INFO] [x] line 46", "[t] [INFO] [x] line 48"]);
    const cut = tailLog(log, 100, 40);
    expect(cut.every((l) => l.startsWith("[t] [INFO]"))).toBe(true);
    expect(tailLog(join(dir, "missing.log"))).toEqual([]);
  });
});

describe("dashboardState", () => {
  it("gives each metered model its full capacity over enabled profiles and skips credit-billed budgets", () => {
    const dir = mkdtempSync(join(tmpdir(), "dash-state-"));
    // Read at 10:00 UTC on Tuesday: 10 h into the day, 34 h into the week.
    const meter = (name: string, metering: Record<string, number>, updatedAt = "2026-12-22T10:00:00Z") => {
      mkdirSync(join(dir, "profiles", name), { recursive: true });
      writeFileSync(join(dir, "profiles", name, "metering.json"), JSON.stringify({ updatedAt, metering }));
    };
    writeFileSync(join(dir, "profiles.json"), JSON.stringify({
      default: "a",
      profiles: { a: { enabled: true }, b: { enabled: true }, off: { enabled: false } },
    }));
    const now = new Date("2026-12-22T12:00:00Z");
    const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
    // Only conversations with a request in the last 30 minutes show; an old-format
    // pin has no time and doesn't.
    writeFileSync(join(dir, "conversations.json"), JSON.stringify({
      c1: { profile: "a", at: ago(29) },
      c2: { profile: "a", at: ago(1) },
      c3: { profile: "b", at: ago(5) },
      idle: { profile: "b", at: ago(31) },
      legacy: "a",
    }));
    const sol = { GPT62SolQueryDailyWord: 40, GPT62SolQueryWeeklyWord: 75 };
    // a's Opus week is spent: M365 refuses it even with 30 left today, so none of today's is usable.
    meter("a", { ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 0, ClaudeOpusQueryDailyWord: 40, ClaudeOpusQueryWeeklyWord: 75, GPT62SolQueryDaily: 40, GPT62SolQueryWeekly: 75, ...sol, GPT63AstraQueryDaily: 0, GPT63AstraQueryWeekly: 0 });
    // b is billed in credits for Opus (allowance keys at 0): no Opus budget.
    meter("b", { ClaudeOpusQueryDaily: 0, ClaudeOpusQuery75: 0, ClaudeOpusQueryDailyWord: 0, ClaudeOpusQueryWeeklyWord: 0, GPT62SolQueryDaily: 10, GPT62SolQueryWeekly: 20, ...sol });
    meter("off", { GPT62SolQueryDaily: 99, GPT62SolQueryWeekly: 99 });
    const prev = process.env.M365_CONFIG_DIR;
    process.env.M365_CONFIG_DIR = dir;
    try {
      const s = dashboardState({ M365_PROFILES_FILE: join(dir, "profiles.json") }, now);
      expect(s.totals).toMatchObject([
        { label: "Opus", dailyLeft: 0, weeklyLeft: 0, dailyCapacity: 40, weeklyCapacity: 75, dailyUsed: 10, weeklyUsed: 75, profiles: 1 },
        { label: "GPT-6.2 Sol", dailyLeft: 50, weeklyLeft: 95, dailyCapacity: 80, weeklyCapacity: 150, dailyUsed: 30, weeklyUsed: 55, profiles: 2 },
      ]);
      const [opusTotal, solTotal] = s.totals;
      // Pace: spend over the time from the window's start to the reading.
      expect(opusTotal.dailyRatePerHour).toBe(1);
      expect(opusTotal.dailyRunwayHours).toBe(0);
      expect(opusTotal.weeklyRunwayHours).toBe(0);
      expect(solTotal.dailyRatePerHour).toBe(3);
      expect(solTotal.weeklyRatePerHour).toBeCloseTo(55 / 34);
      expect(solTotal.dailyResetsAt).toBe("2026-12-23T00:00:00.000Z");
      expect(solTotal.weeklyResetsAt).toBe("2026-12-28T00:00:00.000Z");
      expect(s.profiles.find((p) => p.name === "b")?.budgets.map((b) => b.label)).toEqual(["GPT-6.2 Sol"]);
      expect(s.profiles.find((p) => p.name === "a")?.budgets.map((b) => b.label)).toEqual(["Opus", "GPT-6.2 Sol"]);
      expect(s.profiles.map((p) => [p.name, p.conversations])).toEqual([["a", 2], ["b", 1], ["off", 0]]);
      expect(s.conversations.map((c) => c.key)).toEqual(["c2", "c3", "c1"]);

      // A reading from yesterday: today's allowance has refilled since; the week's hasn't.
      meter("b", { GPT62SolQueryDaily: 10, GPT62SolQueryWeekly: 20, ...sol }, "2026-12-21T20:00:00Z");
      const t = dashboardState({ M365_PROFILES_FILE: join(dir, "profiles.json") }, now);
      expect(t.profiles.find((p) => p.name === "b")?.budgets).toEqual([{ label: "GPT-6.2 Sol", daily: 40, weekly: 20, dayUsed: 0, weekUsed: 55 }]);
    } finally {
      if (prev === undefined) delete process.env.M365_CONFIG_DIR;
      else process.env.M365_CONFIG_DIR = prev;
    }
  });
});

describe("dashboardState tool-profile bindings", () => {
  it("shows each profile's tool profile, client and idle time, and which would be freed", () => {
    const dir = mkdtempSync(join(tmpdir(), "dash-tools-"));
    writeFileSync(join(dir, "profiles.json"), JSON.stringify({
      default: "a",
      profiles: { a: { enabled: true }, b: { enabled: true }, c: { enabled: true }, free: { enabled: true } },
    }));
    const now = new Date("2026-12-22T12:00:00Z");
    const ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
    writeFileSync(join(dir, "tool-bindings.json"), JSON.stringify({
      a: { toolProfile: "tp_aaaaaaaa", userAgent: "omp/14", at: ago(120), calls: 0 },
      b: { toolProfile: "tp_bbbbbbbb", at: ago(360), calls: 0 },
      c: { toolProfile: "tp_cccccccc", at: ago(360), calls: 1 },
    }));
    const prev = process.env.M365_CONFIG_DIR;
    process.env.M365_CONFIG_DIR = dir;
    try {
      const s = dashboardState({ M365_PROFILES_FILE: join(dir, "profiles.json") }, now);
      expect(Object.fromEntries(s.profiles.map((p) => [p.name, p.toolBinding]))).toEqual({
        a: { toolProfile: "tp_aaaaaaaa", userAgent: "omp/14", idleSeconds: 120, calls: 0, expired: false },
        b: { toolProfile: "tp_bbbbbbbb", idleSeconds: 360, calls: 0, expired: true },
        // A tools/call in flight holds the binding however long it idles.
        c: { toolProfile: "tp_cccccccc", idleSeconds: 360, calls: 1, expired: false },
        free: null,
      });
    } finally {
      if (prev === undefined) delete process.env.M365_CONFIG_DIR;
      else process.env.M365_CONFIG_DIR = prev;
    }
  });
});

describe("dashboard access", () => {
  const req = (pathname: string, authorization: string | null = null) =>
    ({ method: "GET", pathname, origin: null, authorization, apiKey: null });
  it("serves the page without the key but not its data", () => {
    const policy = { kind: "none" } as never;
    expect(checkAccess(req("/dashboard"), policy, "k").kind).toBe("allow");
    expect(checkAccess(req("/dashboard/state"), policy, "k").kind).toBe("deny");
    expect(checkAccess(req("/dashboard/state", "Bearer k"), policy, "k").kind).toBe("allow");
  });
});
