import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// auth.ts puts login-debug under homedir(); point that at a temp dir.
const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (orig) => ({
  ...(await orig<typeof import("node:os")>()),
  homedir: () => home.dir,
}));

const stubPage = {
  screenshot: async ({ path }: { path: string }) => writeFileSync(path, "png"),
  content: async () => "<html>secret</html>",
  url: () => "https://login.microsoftonline.com/common/oauth2/nativeclient?code=secret",
};

const mode = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("login-debug capture permissions", () => {
  let previousUmask: number;
  let debugDir: string;

  beforeEach(() => {
    vi.resetModules();
    previousUmask = process.umask(0o022);
    home.dir = mkdtempSync(join(tmpdir(), "m365-capture-"));
    debugDir = join(home.dir, ".config", "opencode-m365", "login-debug");
  });

  afterEach(() => {
    process.umask(previousUmask);
    rmSync(home.dir, { recursive: true, force: true });
  });

  it("creates a 0700 directory with 0600 artifacts", async () => {
    const { capture } = await import("./auth.js");
    await capture(stubPage, "step0");
    expect(mode(debugDir)).toBe(0o700);
    const files = readdirSync(debugDir).sort();
    expect(files).toEqual(["step0.html", "step0.png", "step0.url.txt"]);
    for (const file of files) expect(mode(join(debugDir, file))).toBe(0o600);
  });

  it("tightens a pre-existing 0755 directory and overwritten 0644 files", async () => {
    mkdirSync(debugDir, { recursive: true, mode: 0o755 });
    chmodSync(debugDir, 0o755);
    for (const ext of ["png", "html", "url.txt"]) {
      writeFileSync(join(debugDir, `step0.${ext}`), "old", { mode: 0o644 });
    }
    const { capture } = await import("./auth.js");
    await capture(stubPage, "step0");
    expect(mode(debugDir)).toBe(0o700);
    for (const file of readdirSync(debugDir)) expect(mode(join(debugDir, file))).toBe(0o600);
  });
});
