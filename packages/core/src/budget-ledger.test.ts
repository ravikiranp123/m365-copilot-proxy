import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileAccount, runInAccount } from "./account-scope.js";
import { readLedger, recordUsage, utcWeekStart } from "./budget-ledger.js";
import {
  activePriorityAccessExhaustion,
  noteMeteringReading,
  notePriorityAccessExhausted,
  resetPriorityAccessState,
} from "./priority-access.js";

let dir: string;
const saved = { cfg: process.env.M365_CONFIG_DIR, prof: process.env.M365_PROFILES };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ledger-"));
  process.env.M365_CONFIG_DIR = dir;
  process.env.M365_PROFILES = "1";
  resetPriorityAccessState();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (saved.cfg === undefined) delete process.env.M365_CONFIG_DIR;
  else process.env.M365_CONFIG_DIR = saved.cfg;
  if (saved.prof === undefined) delete process.env.M365_PROFILES;
  else process.env.M365_PROFILES = saved.prof;
  resetPriorityAccessState();
});

const now = new Date("2026-12-22T10:00:00Z");

describe("budget ledger", () => {
  it("weeks start on Monday UTC", () => {
    expect(utcWeekStart(new Date("2026-12-27T23:00:00Z"))).toBe("2026-12-21");
    expect(utcWeekStart(new Date("2026-12-21T00:00:00Z"))).toBe("2026-12-21");
  });

  it("counts spend from drops in the remaining allowance", () => {
    const scope = profileAccount("a");
    recordUsage(scope, { opus: { daily: 40, weekly: 75 } }, now);
    recordUsage(scope, { opus: { daily: 38, weekly: 73 } }, now);
    const u = readLedger(scope).usage.opus;
    expect(u.dayUsed).toBe(2);
    expect(u.weekUsed).toBe(2);
    // next day: daily resets, weekly keeps counting
    const next = new Date("2026-12-23T01:00:00Z");
    recordUsage(scope, { opus: { daily: 40, weekly: 72 } }, next);
    recordUsage(scope, { opus: { daily: 39, weekly: 71 } }, next);
    const v = readLedger(scope).usage.opus;
    expect(v.dayUsed).toBe(1);
    expect(v.weekUsed).toBe(4);
  });

  it("a refusal is persisted per profile and survives a restart", () => {
    const a = profileAccount("a");
    runInAccount(a, () =>
      notePriorityAccessExhausted("opus", { window: "day", resetsAt: new Date("2026-12-23T00:00:00Z"), message: "out" }, now),
    );
    resetPriorityAccessState(); // simulated restart
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", now))?.message).toBe("out");
    expect(runInAccount(profileAccount("b"), () => activePriorityAccessExhaustion("opus", now))).toBeNull();
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", new Date("2026-12-23T00:00:01Z")))).toBeNull();
  });

  it("a metering reading at 0 marks the budget out before any refusal", () => {
    const a = profileAccount("a");
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 0, ClaudeOpusQuery75: 12 }, now));
    const wall = runInAccount(a, () => activePriorityAccessExhaustion("opus", now));
    expect(wall?.window).toBe("day");
    expect(readLedger(a).walls.opus.resetsAt).toBe("2026-12-23T00:00:00.000Z");
  });

  it("weekly at 0 is a wall until Monday even with some of today left (§80 F235)", () => {
    const a = profileAccount("a");
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 0 }, now));
    const wall = runInAccount(a, () => activePriorityAccessExhaustion("opus", now));
    expect(wall?.window).toBe("week");
    expect(readLedger(a).walls.opus.resetsAt).toBe("2026-12-28T00:00:00.000Z");
  });

  it("a reading with both allowances above 0 lifts a metering wall, not a refusal's", () => {
    const a = profileAccount("a");
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 0 }, now));
    resetPriorityAccessState(); // a restart: the wall comes back from the ledger
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 5 }, now));
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", now))).toBeNull();
    expect(readLedger(a).walls.opus).toBeUndefined();
    // A refusal's wall stays until its reset whatever the reading says.
    runInAccount(a, () =>
      notePriorityAccessExhausted("opus", { window: "day", resetsAt: new Date("2026-12-23T00:00:00Z"), message: "out" }, now),
    );
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 30, ClaudeOpusQuery75: 5 }, now));
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", now))?.message).toBe("out");
  });

  it("writes nothing with profiles off", () => {
    delete process.env.M365_PROFILES;
    const a = profileAccount("a");
    runInAccount(a, () => noteMeteringReading({ ClaudeOpusQueryDaily: 0 }, now));
    expect(runInAccount(a, () => activePriorityAccessExhaustion("opus", now))).toBeNull();
    expect(readLedger(a)).toEqual({ walls: {}, usage: {} });
  });
});
