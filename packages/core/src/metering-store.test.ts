import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordMetering, readMetering } from "./metering-store.js";
import { profileAccount, runInAccount, defaultAccount } from "./account-scope.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "metering-store-"));
  process.env.M365_CONFIG_DIR = join(home, "cfg");
});
afterEach(() => {
  delete process.env.M365_CONFIG_DIR;
  rmSync(home, { recursive: true, force: true });
});

describe("metering-store", () => {
  it("round-trips a snapshot for the current account", () => {
    const a = profileAccount("a");
    runInAccount(a, () => recordMetering({ ClaudeOpusQuery75: 10, ClaudeOpusQueryDaily: 5 }));
    const snap = readMetering(a);
    expect(snap?.metering).toEqual({ ClaudeOpusQuery75: 10, ClaudeOpusQueryDaily: 5 });
    expect(typeof snap?.updatedAt).toBe("string");
  });

  it("keeps snapshots per account", () => {
    const a = profileAccount("a");
    const b = profileAccount("b");
    runInAccount(a, () => recordMetering({ ClaudeOpusQueryDaily: 1 }));
    expect(readMetering(a)?.metering).toEqual({ ClaudeOpusQueryDaily: 1 });
    expect(readMetering(b)).toBeNull();
  });

  it("ignores an empty or missing map and returns null when unread", () => {
    const a = profileAccount("a");
    runInAccount(a, () => recordMetering(null));
    runInAccount(a, () => recordMetering({}));
    expect(readMetering(a)).toBeNull();
    expect(readMetering(defaultAccount())).toBeNull();
  });
});
