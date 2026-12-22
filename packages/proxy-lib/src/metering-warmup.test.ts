import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { meteringWarmupState, resetMeteringWarmup, warmMetering } from "./metering-warmup.js";

describe("warmMetering", () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.M365_CONFIG_DIR;
    const dir = mkdtempSync(join(tmpdir(), "warm-"));
    mkdirSync(join(dir, "profiles", "metered"), { recursive: true });
    writeFileSync(join(dir, "profiles", "metered", "metering.json"), JSON.stringify({ updatedAt: "x", metering: { A: 1 } }));
    process.env.M365_CONFIG_DIR = dir;
    resetMeteringWarmup();
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.M365_CONFIG_DIR;
    else process.env.M365_CONFIG_DIR = prev;
  });

  it("runs one turn per profile, metered or not, one at a time, survives a failure and never retries", async () => {
    const calls: string[] = [];
    let inFlight = 0;
    const turn = async (name: string) => {
      expect(++inFlight).toBe(1);
      calls.push(name);
      await new Promise((r) => setImmediate(r));
      inFlight--;
      if (name === "bad") throw new Error("boom");
    };
    const env = { M365_METERING_WARMUP_GAP_MS: "0" };
    const run = warmMetering(["metered", "bad", "fresh"], env, turn);
    expect(warmMetering(["other"], env, turn)).toBeNull(); // single-flight
    await run;
    expect(calls).toEqual(["metered", "bad", "fresh"]);
    expect(meteringWarmupState()).toEqual({ running: false, done: 3, total: 3 });
    expect(warmMetering(["metered", "bad", "fresh"], env, turn)).toBeNull();
    // The dashboard's Refresh reruns every profile.
    await warmMetering(["metered", "fresh"], env, turn, { force: true });
    expect(calls).toEqual(["metered", "bad", "fresh", "metered", "fresh"]);
  });

  it("a forced refresh runs even with the startup sweep off", async () => {
    const calls: string[] = [];
    await warmMetering(["fresh"], { M365_METERING_WARMUP: "0", M365_METERING_WARMUP_GAP_MS: "0" }, async (n) => { calls.push(n); }, { force: true });
    expect(calls).toEqual(["fresh"]);
  });

  it("is off with M365_METERING_WARMUP=0", () => {
    expect(warmMetering(["fresh"], { M365_METERING_WARMUP: "0" }, async () => {})).toBeNull();
  });
});
