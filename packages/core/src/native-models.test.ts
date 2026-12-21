import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseNativeModelId, loadNativeModels, nativeSettings, resetNativeModelsCache, shippedNativeModelsPath } from "./native-models.js";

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
    expect(nativeSettings("gpt-6-sol", "streamhub", opts)).toEqual({ streamHubVariants: ["feature.enableFluxV4"], continuationHint: false });
    expect(nativeSettings("gpt-6.2-sol-substrate", "streamhub", opts).streamHubVariants).toEqual(["feature.enableFluxV4"]);
    // chathub overlay is empty — the model gets the code default.
    expect(nativeSettings("gpt-6-sol", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false });
  });

  it("gives the Opus rows the continuation hint on streamhub, nothing on chathub", () => {
    expect(nativeSettings("claude-opus-4.8", "streamhub", opts)).toEqual({ streamHubVariants: [], continuationHint: true });
    expect(nativeSettings("claude-opus-5.5", "streamhub", opts).continuationHint).toBe(true);
    expect(nativeSettings("claude-opus-4.8", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false });
  });

  it("gives an unlisted model the code default on both transports", () => {
    expect(nativeSettings("some-model", "streamhub", opts)).toEqual({ streamHubVariants: [], continuationHint: false });
    expect(nativeSettings("some-model", "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false });
  });

  it("the chathub overlay adds nothing for every shipped model", () => {
    for (const m of ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "claude-opus-4.8", "claude-opus-5.5"]) {
      expect(nativeSettings(m, "chathub", opts)).toEqual({ streamHubVariants: [], continuationHint: false });
    }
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
    expect(nativeSettings("gpt-6-sol", "streamhub", { env: {}, overridePath: user })).toEqual({ streamHubVariants: ["feature.enableFluxV4"], continuationHint: true });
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
