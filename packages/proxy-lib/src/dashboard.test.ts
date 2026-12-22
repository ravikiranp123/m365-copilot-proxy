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
  it("sums every metered model over enabled profiles into the overall budget", () => {
    const dir = mkdtempSync(join(tmpdir(), "dash-state-"));
    const meter = (name: string, metering: Record<string, number>) => {
      mkdirSync(join(dir, "profiles", name), { recursive: true });
      writeFileSync(join(dir, "profiles", name, "metering.json"), JSON.stringify({ updatedAt: "2026-12-22T00:00:00Z", metering }));
    };
    writeFileSync(join(dir, "profiles.json"), JSON.stringify({
      default: "a",
      profiles: { a: { enabled: true }, b: { enabled: true }, off: { enabled: false } },
    }));
    writeFileSync(join(dir, "conversations.json"), JSON.stringify({ c1: "a", c2: "a", c3: "b" }));
    meter("a", { ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 60, GPT62SolQueryDaily: 40, GPT62SolQueryWeekly: 75 });
    meter("b", { GPT62SolQueryDaily: 10, GPT62SolQueryWeekly: 20 });
    meter("off", { GPT62SolQueryDaily: 99, GPT62SolQueryWeekly: 99 });
    const prev = process.env.M365_CONFIG_DIR;
    process.env.M365_CONFIG_DIR = dir;
    try {
      const s = dashboardState({ M365_PROFILES_FILE: join(dir, "profiles.json") });
      expect(s.overall).toEqual({ dailyLeft: 80, weeklyLeft: 155, dailyCap: 80, weeklyCap: 155, models: 2 });
      expect(s.totals.find((t) => t.label === "GPT-6.2 Sol")).toMatchObject({ dailyLeft: 50, profiles: 2 });
      expect(s.profiles.map((p) => [p.name, p.conversations])).toEqual([["a", 2], ["b", 1], ["off", 0]]);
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
