import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tailLog } from "./dashboard.js";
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
