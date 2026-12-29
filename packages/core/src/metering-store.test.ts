import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordMetering, readMeteringSnapshot } from "./metering-store.js";
import { profileAccount, runInAccount, defaultAccount } from "./account-scope.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "metering-store-"));
  process.env.M365_CONFIG_DIR = join(home, "cfg");
  process.env.M365_PROFILES = "1";
});
afterEach(() => {
  delete process.env.M365_CONFIG_DIR;
  delete process.env.M365_PROFILES;
  rmSync(home, { recursive: true, force: true });
});

describe("metering-store", () => {
  it("round-trips a snapshot for the current account", () => {
    const a = profileAccount("a");
    runInAccount(a, () => recordMetering({ ClaudeOpusQuery75: 10, ClaudeOpusQueryDaily: 5 }));
    const snap = readMeteringSnapshot(a);
    expect(snap?.metering).toEqual({ ClaudeOpusQuery75: 10, ClaudeOpusQueryDaily: 5 });
    expect(typeof snap?.updatedAt).toBe("string");
  });

  it("keeps snapshots per account", () => {
    const a = profileAccount("a");
    const b = profileAccount("b");
    runInAccount(a, () => recordMetering({ ClaudeOpusQueryDaily: 1 }));
    expect(readMeteringSnapshot(a)?.metering).toEqual({ ClaudeOpusQueryDaily: 1 });
    expect(readMeteringSnapshot(b)).toBeNull();
  });

  it("ignores an empty or missing map and returns null when unread", () => {
    const a = profileAccount("a");
    runInAccount(a, () => recordMetering(null));
    runInAccount(a, () => recordMetering({}));
    expect(readMeteringSnapshot(a)).toBeNull();
    expect(readMeteringSnapshot(defaultAccount())).toBeNull();
  });

  it("writes nothing with the profile layer off (profiles-off matches upstream)", () => {
    delete process.env.M365_PROFILES;
    const a = profileAccount("a");
    runInAccount(a, () => recordMetering({ ClaudeOpusQueryDaily: 1 }));
    expect(readMeteringSnapshot(a)).toBeNull();
  });
});
