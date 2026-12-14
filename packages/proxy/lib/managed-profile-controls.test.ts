import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ManagedProfileControls } from "./managed-profile-controls.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("ManagedProfileControls", () => {
  it("persists enabled state, prunes removed profiles, and keeps drain volatile", () => {
    const directory = mkdtempSync(join(tmpdir(), "managed-admin-controls-"));
    directories.push(directory);
    const path = join(directory, "admin.json");
    const controls = new ManagedProfileControls(path);

    controls.setEnabled("a", false);
    controls.beginDrain("b");
    expect(controls.enabled("a")).toBe(false);
    expect(controls.availableForNewThreads("b")).toBe(false);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, disabled: ["a"] });

    const restored = new ManagedProfileControls(path);
    expect(restored.enabled("a")).toBe(false);
    expect(restored.isDraining("b")).toBe(false);
    restored.syncProfiles(["b"]);
    expect(restored.enabled("a")).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, disabled: [] });
  });
});
