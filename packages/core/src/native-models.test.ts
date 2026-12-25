import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHIPPED_NATIVE_MODELS, baseNativeModelId, loadNativeModels, nativeSettings, resetNativeModelsCache, shippedNativeModelsPath } from "./native-models.js";

// The temp file is named user.json, NOT native-models.json, so a /user.json/
// error-message match can tell it apart from the shipped file (F24).
function tmpFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-models-"));
  const path = join(dir, "user.json");
  writeFileSync(path, content);
  return path;
}

afterEach(() => resetNativeModelsCache());

describe("baseNativeModelId", () => {
  it("strips route and -substrate suffixes and lower-cases", () => {
    expect(baseNativeModelId("gpt-6.2-sol-substrate")).toBe("gpt-6.2-sol");
    expect(baseNativeModelId("gpt-6.2-sol(chat)_272k")).toBe("gpt-6.2-sol");
    expect(baseNativeModelId("Claude-Opus-4.8")).toBe("claude-opus-4.8");
  });
});

describe("nativeSettings — shipped defaults, per transport", () => {
  const opts = { env: {}, overridePath: "/nonexistent/override.json" } as const;

  it("adds the FluxV4 variant to the GPT-6 Sol family only on streamhub", () => {
    expect(nativeSettings("gpt-6-sol", "streamhub", opts)).toEqual({ streamHubVariants: ["feature.enableFluxV4"], continuationHint: false, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
    expect(nativeSettings("gpt-6.2-sol-substrate", "streamhub", opts).streamHubVariants).toEqual(["feature.enableFluxV4"]);
    // chathub overlay is empty — the model gets the code default.
    expect(nativeSettings("gpt-6-sol", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("gives the Opus rows the continuation hint on streamhub, nothing on chathub", () => {
    expect(nativeSettings("claude-opus-4.8", "streamhub", opts)).toEqual({ streamHubVariants: [], continuationHint: true, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
    expect(nativeSettings("claude-opus-5.5", "streamhub", opts).continuationHint).toBe(true);
    expect(nativeSettings("claude-opus-4.8", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("gives an unlisted model the code default on both transports", () => {
    expect(nativeSettings("some-model", "streamhub", opts)).toEqual({ streamHubVariants: [], continuationHint: false, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
    expect(nativeSettings("some-model", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("the chathub overlay sets only call limits, no variants or hint", () => {
    for (const m of ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "claude-opus-4.8", "claude-opus-5.5"]) {
      expect(nativeSettings(m, "chathub", opts)).toMatchObject({ streamHubVariants: [], continuationHint: false });
    }
  });

  it("rolls Chathub's 20-call models over at 19 on every turn", () => {
    for (const m of ["claude-opus-5.5", "claude-sonnet-5.5", "gpt-6.1-sol", "gpt-6-think-deeper"]) {
      expect(nativeSettings(m, "chathub", opts)).toMatchObject({ turnCallLimit: 19, firstTurnCallLimit: 19 });
    }
    expect(nativeSettings("gpt-6.2-sol", "chathub", opts)).toMatchObject({ turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("rolls claude-auto and Sonnet 5.5 over at 19 on their first StreamHub turn only", () => {
    expect(nativeSettings("claude-auto", "streamhub", opts)).toEqual({ streamHubVariants: [], continuationHint: true, turnCallLimit: 99, firstTurnCallLimit: 19, firstTurnStrategy: "prime", handoverNote: true });
    expect(nativeSettings("claude-sonnet-5.5", "streamhub", opts)).toMatchObject({ turnCallLimit: 99, firstTurnCallLimit: 19 });
    expect(nativeSettings("claude-opus-5.5", "streamhub", opts)).toMatchObject({ turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });
});

describe("nativeSettings — precedence (code default < shipped < user), per transport", () => {
  it("lets a user overlay override a shipped field for the same transport/model", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "gpt-6-sol": { streamHubVariants: ["feature.other"] } } }));
    expect(nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user }).streamHubVariants).toEqual(["feature.other"]);
    // A field the user didn't set keeps the shipped value.
    expect(nativeSettings("claude-opus-4.8", "streamhub", { env: {}, overridePath: user }).continuationHint).toBe(true);
  });

  it("merges user overlay field-by-field over the shipped overlay", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "gpt-6-sol": { continuationHint: true } } }));
    // continuationHint from user, streamHubVariants from shipped.
    expect(nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user })).toEqual({ streamHubVariants: ["feature.enableFluxV4"], continuationHint: true, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("applies a user overlay only to the transport it names", () => {
    const user = tmpFile(JSON.stringify({ chathub: { "gpt-6-sol": { streamHubVariants: ["chat-only"] } } }));
    expect(nativeSettings("gpt-6-sol", "chathub", { env: {}, overridePath: user }).streamHubVariants).toEqual(["chat-only"]);
    // streamhub keeps the shipped value.
    expect(nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user }).streamHubVariants).toEqual(["feature.enableFluxV4"]);
  });

  it("reads the override path from M365_NATIVE_MODELS_FILE", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "claude-opus-4.8": { continuationHint: false } } }));
    expect(nativeSettings("claude-opus-4.8", "streamhub", { env: { M365_NATIVE_MODELS_FILE: user } }).continuationHint).toBe(false);
  });
});

describe("first-turn strategy and handover note", () => {
  const opts = { env: {}, overridePath: "/nonexistent/override.json" } as const;

  it("primes claude-auto (no turn budget) and rolls Sonnet 5.5 over on StreamHub", () => {
    expect(nativeSettings("claude-auto", "streamhub", opts).firstTurnStrategy).toBe("prime");
    expect(nativeSettings("claude-sonnet-5.5", "streamhub", opts).firstTurnStrategy).toBe("rollover");
    expect(nativeSettings("some-model", "chathub", opts)).toMatchObject({ firstTurnStrategy: "rollover", handoverNote: true });
  });

  it("takes both from a user overlay, and rejects an unknown strategy", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "claude-auto": { firstTurnStrategy: "rollover", handoverNote: false } } }));
    expect(nativeSettings("claude-auto", "streamhub", { env: {}, overridePath: user })).toMatchObject({ firstTurnStrategy: "rollover", handoverNote: false, firstTurnCallLimit: 19 });
    const bad = tmpFile(JSON.stringify({ chathub: { "m-a": { firstTurnStrategy: "drain" } } }));
    expect(() => loadNativeModels({ env: {}, overridePath: bad })).toThrow(/user\.json.*firstTurnStrategy/);
  });
});

describe("call limits in a user overlay", () => {
  it("defaults firstTurnCallLimit to the row's turnCallLimit, and keeps an explicit one", () => {
    const user = tmpFile(JSON.stringify({ chathub: { "m-a": { turnCallLimit: 30 }, "m-b": { turnCallLimit: 30, firstTurnCallLimit: 10 } } }));
    const o = { env: {}, overridePath: user };
    expect(nativeSettings("m-a", "chathub", o)).toMatchObject({ turnCallLimit: 30, firstTurnCallLimit: 30 });
    expect(nativeSettings("m-b", "chathub", o)).toMatchObject({ turnCallLimit: 30, firstTurnCallLimit: 10 });
  });

  it("merges a user limit over a shipped row field by field", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "claude-auto": { turnCallLimit: 50 } } }));
    expect(nativeSettings("claude-auto", "streamhub", { env: {}, overridePath: user })).toMatchObject({ continuationHint: true, turnCallLimit: 50, firstTurnCallLimit: 19 });
  });

  it("rejects a negative or fractional limit, naming the file and field", () => {
    for (const bad of [-1, 2.5, "19"]) {
      const user = tmpFile(JSON.stringify({ chathub: { "m-a": { turnCallLimit: bad } } }));
      expect(() => loadNativeModels({ env: {}, overridePath: user })).toThrow(/user\.json.*turnCallLimit/);
    }
  });
});

describe("loadNativeModels — fail closed", () => {
  it("throws naming the user file on invalid JSON", () => {
    const user = tmpFile("{ not json");
    expect(() => loadNativeModels({ env: {}, overridePath: user })).toThrow(/user\.json/);
  });

  it("throws naming the field on an unknown overlay field", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "gpt-6-sol": { streamHubVariant: ["typo"] } } }));
    expect(() => loadNativeModels({ env: {}, overridePath: user })).toThrow(/streamHubVariant/);
  });

  it("throws naming the field on a wrong-typed value", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "gpt-6-sol": { continuationHint: "yes" } } }));
    expect(() => loadNativeModels({ env: {}, overridePath: user })).toThrow(/continuationHint/);
  });

  it("throws naming the shipped file when it is missing or invalid", () => {
    expect(() => loadNativeModels({ env: {}, defaultsPath: "/nope/native-models.json", overridePath: "/nonexistent.json" })).toThrow(/nope\/native-models.json/);
  });
});

describe("shippedNativeModelsPath", () => {
  it("resolves to an existing config/native-models.json", () => {
    const path = shippedNativeModelsPath();
    expect(path).toMatch(/config[/\\]native-models\.json$/);
    // Not the fallback guess: the file actually exists (F23).
    expect(existsSync(path)).toBe(true);
  });
});

describe("embedded shipped defaults (bundle-safe)", () => {
  it("loads the shipped defaults without reading any file (any cwd / bundled proxy)", () => {
    // No defaultsPath and no user override: the shipped defaults come from the
    // embedded constant, so this works even when no config/ file is reachable
    // (the Nitro bundle stubs import.meta.url to file:///_entry.js).
    const models = loadNativeModels({ env: {}, overridePath: "/definitely/not/here.json" });
    expect(models.streamhub.get("claude-opus-4.8")).toEqual({ streamHubVariants: [], continuationHint: true, turnCallLimit: 99, firstTurnCallLimit: 99, firstTurnStrategy: "rollover", handoverNote: true });
    expect(models.streamhub.get("gpt-6-sol")?.streamHubVariants).toEqual(["feature.enableFluxV4"]);
  });

  it("the embedded constant matches the tracked config/native-models.json (no drift)", () => {
    const tracked = JSON.parse(readFileSync(shippedNativeModelsPath(), "utf8"));
    // The tracked file carries a `$schema` pointer the constant omits; compare the overlays.
    expect(tracked.streamhub).toEqual(SHIPPED_NATIVE_MODELS.streamhub);
    expect(tracked.chathub ?? {}).toEqual(SHIPPED_NATIVE_MODELS.chathub ?? {});
  });
});

describe("overlay key normalization (F21)", () => {
  it("merges a user row written with a route/case variant over the shipped base id", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "GPT-6-Sol": { continuationHint: true } } }));
    const s = nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user });
    // continuationHint from the (normalized) user row, FluxV4 variant from shipped.
    expect(s.continuationHint).toBe(true);
    expect(s.streamHubVariants).toEqual(["feature.enableFluxV4"]);
  });

  it("looks up a model with a -substrate suffix via the normalized key", () => {
    const user = tmpFile(JSON.stringify({ streamhub: { "gpt-6-sol-substrate": { streamHubVariants: ["x"] } } }));
    expect(nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user }).streamHubVariants).toEqual(["x"]);
  });
});
