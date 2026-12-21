import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfileRegistry, loadRawProfileRegistry, resolveProfile, applyProfileDefaults, resolveDefaultKeyword, validateNonOverlappingDataDirs, type ProfileRegistry, type ProfileConfig } from "./profiles.js";
import { homedir } from "node:os";
import { resolve } from "node:path";

import {
  resolveDataDir,
  splitProfileModel,
  withProfileModels,
} from "./profiles.js";

describe("profile model IDs", () => {
  it("splits the explicit m365/<profile>/<model> form even for an unknown profile", () => {
    expect(splitProfileModel("m365/ato/gpt-6.1-sol", [])).toEqual({
      profile: "ato",
      model: "gpt-6.1-sol",
    });
  });

  it("splits the bare <profile>/<model> form only for a known profile", () => {
    expect(splitProfileModel("ato/gpt-6.1-sol", ["ato"])).toEqual({
      profile: "ato",
      model: "gpt-6.1-sol",
    });
    expect(splitProfileModel("someone/gpt-6.1-sol", ["ato"])).toEqual({
      model: "someone/gpt-6.1-sol",
    });
  });

  it("leaves an unprefixed model alone", () => {
    expect(splitProfileModel("gpt-6.1-sol", ["ato"])).toEqual({ model: "gpt-6.1-sol" });
    expect(splitProfileModel("claude-opus-5[1m]", ["ato"])).toEqual({ model: "claude-opus-5[1m]" });
  });
});

describe("profile data dirs", () => {
  it("expands ~ and resolves relative paths against the repo root", () => {
    expect(resolveDataDir("~")).toBe(homedir());
    expect(resolveDataDir("~/.config/opencode-m365")).toBe(
      resolve(homedir(), ".config/opencode-m365"),
    );
    expect(resolveDataDir(".m365-profiles/h2564")).toBe(resolve(".m365-profiles/h2564"));
  });
});

describe("withProfileModels", () => {
  const payload = {
    object: "list" as const,
    data: [
      { id: "gpt-6.1-sol", object: "model", created: 1, owned_by: "microsoft" },
      { id: "claude-sonnet", object: "model", created: 1, owned_by: "microsoft" },
    ],
  };

  it("keeps bare IDs and adds one namespaced copy per profile", () => {
    const out = withProfileModels(payload, ["default", "ato"]);
    expect(out.data.map((m) => m.id)).toEqual([
      "gpt-6.1-sol",
      "claude-sonnet",
      "default/gpt-6.1-sol",
      "default/claude-sonnet",
      "ato/gpt-6.1-sol",
      "ato/claude-sonnet",
    ]);
    expect(out.data.find((m) => m.id === "ato/gpt-6.1-sol")?.owned_by).toBe("microsoft/ato");
  });

  it("does not duplicate an already-namespaced id", () => {
    const out = withProfileModels(payload, ["ato"]);
    expect(new Set(out.data.map((m) => m.id)).size).toBe(out.data.length);
  });
});

describe("resolveDefaultKeyword", () => {
  const registryWith = (profiles: string[], defaultProfile?: string): ProfileRegistry => ({
    profiles: Object.fromEntries(profiles.map((name) => [name, { port: 4141 }])),
    ...(defaultProfile ? { defaultProfile } : {}),
  });

  it('passes non-"default" names through unchanged', () => {
    expect(resolveDefaultKeyword("ato", registryWith(["ato"]))).toBe("ato");
  });

  it('prefers a profile literally named "default" over defaultProfile', () => {
    const registry = registryWith(["default", "ato"], "ato");
    expect(resolveDefaultKeyword("default", registry)).toBe("default");
  });

  it('resolves via defaultProfile when no literal "default" profile exists', () => {
    const registry = registryWith(["ato", "h2564"], "ato");
    expect(resolveDefaultKeyword("default", registry)).toBe("ato");
  });

  it('throws when "default" is requested with no literal profile and no defaultProfile set', () => {
    const registry = registryWith(["ato"]);
    expect(() => resolveDefaultKeyword("default", registry)).toThrow(/no "defaultProfile" set/);
  });

  it("throws when defaultProfile points at an unregistered profile", () => {
    const registry = registryWith(["ato"], "ghost");
    expect(() => resolveDefaultKeyword("default", registry)).toThrow(/does not match any registered profile/);
  });
});



describe("profile defaults merging", () => {
  const defaults = {
    env: { A: "1", B: "2" },
    observe: { accessLog: true },
    modelPolicy: { routes: [{ modelId: "x", target: { provider: "m365", modelId: "y" } }], rules: [] }
  };

  it("shallow merges env and observe, profile wins", () => {
    const p: ProfileConfig = { port: 1000, dataDir: "d", env: { B: "profile2", C: "3" }, observe: { accessLog: false } };
    const r = resolveProfile(p, defaults);
    expect(r.env).toEqual({ A: "1", B: "profile2", C: "3" });
    expect(r.observe).toEqual({ accessLog: false });
    expect(r.modelPolicy).toEqual(defaults.modelPolicy);
  });

  it("does not overwrite a profile's modelPolicy", () => {
    const customPolicy = { routes: [{ modelId: "z", target: { provider: "m365", modelId: "w" } }], rules: [] };
    const p: ProfileConfig = { port: 1000, dataDir: "d", env: {}, modelPolicy: customPolicy };
    const r = resolveProfile(p, defaults);
    expect(r.modelPolicy).toEqual(customPolicy);
  });

  it("skips merge when inheritDefaults is false", () => {
    const p: ProfileConfig = { port: 1000, dataDir: "d", env: { C: "3" }, inheritDefaults: false };
    const r = resolveProfile(p, defaults);
    expect(r.env).toEqual({ C: "3" });
    expect(r.observe).toBeUndefined();
    expect(r.modelPolicy).toBeUndefined();
  });

  it("applyProfileDefaults drops the defaults block from the result", () => {
    const reg: ProfileRegistry = {
      defaultProfile: "test1",
      defaults,
      profiles: {
        test1: { port: 1000, dataDir: "d1", env: {} },
        test2: { port: 1001, dataDir: "d2", env: { C: "3" }, inheritDefaults: false }
      }
    };
    const resolved = applyProfileDefaults(reg);
    expect(resolved.defaults).toBeUndefined();
    expect(resolved.profiles.test1.env).toEqual({ A: "1", B: "2" });
    expect(resolved.profiles.test2.env).toEqual({ C: "3" });
  });
});

describe("profile registry validation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function registry(value: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "m365-profiles-"));
    dirs.push(dir);
    const path = join(dir, "profiles.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  }

  it("accepts distinct valid profiles and a valid defaultProfile", () => {
    const path = registry({
      defaultProfile: "ato",
      profiles: {
        ato: { port: 4141, env: { M365_AGENT_ID: "T_123" }, models: ["gpt-5.5"] },
        "work.secondary": { port: 4142 },
      },
    });
    expect(loadProfileRegistry(path).defaultProfile).toBe("ato");
  });

  it("rejects invalid names and ports", () => {
    expect(() => loadProfileRegistry(registry({ profiles: { "bad/name": { port: 4141 } } }))).toThrow(/invalid profile name/);
    for (const port of [0, 65536, 1.5, "4141"]) {
      expect(() => loadProfileRegistry(registry({ profiles: { ato: { port } } }))).toThrow(/invalid port/);
    }
  });

  it("rejects duplicate ports before routing can become ambiguous", () => {
    const path = registry({ profiles: { ato: { port: 4141 }, h2564: { port: 4141 } } });
    expect(() => loadProfileRegistry(path)).toThrow(/both use port 4141/);
  });

  it("rejects a dangling defaultProfile", () => {
    const path = registry({ defaultProfile: "ghost", profiles: { ato: { port: 4141 } } });
    expect(() => loadProfileRegistry(path)).toThrow(/does not match any registered profile/);
  });

  it("rejects non-string env values and model entries", () => {
    expect(() => loadProfileRegistry(registry({ profiles: { ato: { port: 4141, env: { SECRET: 42 } } } }))).toThrow(/env values must be strings/);
    expect(() => loadProfileRegistry(registry({ profiles: { ato: { port: 4141, models: ["gpt-5.5", 7] } } }))).toThrow(/models must be an array of strings/);
  });
});

describe("managed profile routing", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function registry(value: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "m365-managed-profiles-"));
    dirs.push(dir);
    const path = join(dir, "profiles.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  }

  it("defaults configured routing to auto mode and keeps its gateway port distinct", () => {
    const path = registry({
      routing: { port: 4140 },
      profiles: { included: { port: 4141, dataDir: "./included" } },
    });
    expect(loadProfileRegistry(path).routing).toEqual({ mode: "auto", port: 4140 });
  });

  it("preserves an explicitly configured fixed routing mode", () => {
    const path = registry({
      routing: { mode: "fixed", port: 4140 },
      profiles: { included: { port: 4141, dataDir: "./included" } },
    });
    expect(loadProfileRegistry(path).routing).toEqual({ mode: "fixed", port: 4140 });
  });

  it("validates routing modes and gateway ports against worker ports", () => {
    for (const routing of [
      { mode: "random", port: 4140 },
      { mode: null, port: 4140 },
      { mode: "auto", port: 0 },
      { mode: "fixed", port: 4141 },
    ]) {
      const path = registry({ routing, profiles: { included: { port: 4141, dataDir: "./included" } } });
      expect(() => loadProfileRegistry(path)).toThrow(/routing|port/i);
    }
  });

  it("rejects account directories that overlap through canonical symlink paths", () => {
    const root = mkdtempSync(join(tmpdir(), "m365-managed-dirs-"));
    dirs.push(root);
    const real = join(root, "accounts");
    mkdirSync(real);
    symlinkSync(real, join(root, "alias"));
    const path = registry({
      routing: { mode: "auto", port: 4140 },
      profiles: {
        included: { port: 4141, dataDir: join(real, "included") },
        premium: { port: 4142, dataDir: join(root, "alias", "included", "nested") },
      },
    });
    expect(() => loadProfileRegistry(path)).toThrow(/overlap/i);
  });

  it("checks resolved paths for equality and ancestor overlap", () => {
    expect(() => validateNonOverlappingDataDirs({
      included: "/var/lib/m365/accounts/included",
      premium: "/var/lib/m365/accounts/included/cache",
    })).toThrow(/overlap/i);
    expect(() => validateNonOverlappingDataDirs({
      included: "/var/lib/m365/accounts/included",
      premium: "/var/lib/m365/accounts/premium",
    })).not.toThrow();
  });

  it("leaves legacy registries without routing outside managed directory checks", () => {
    const path = registry({
      profiles: {
        first: { port: 4141, dataDir: "/same/account" },
        second: { port: 4142, dataDir: "/same/account" },
      },
    });
    expect(loadProfileRegistry(path).routing).toBeUndefined();
  });
});
