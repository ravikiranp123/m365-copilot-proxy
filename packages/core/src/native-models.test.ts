import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseNativeModelId, loadNativeModels, nativeModelConfig, resetNativeModelsCache, shippedNativeModelsPath } from "./native-models.js";

const SHIPPED = shippedNativeModelsPath();

function tmpFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-models-"));
  const path = join(dir, name);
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

describe("loadNativeModels — shipped defaults", () => {
  it("loads the tracked config with the expected rows", () => {
    const models = loadNativeModels({ env: {}, overridePath: "/nonexistent/override.json" });
    expect(models.get("claude-opus-4.8")).toEqual({
      transport: "chathub",
      scenario: "OfficeWebIncludedCopilot",
      licenseType: "Starter",
      streamHubVariants: [],
      continuationHint: true,
    });
    expect(models.get("gpt-6-sol")).toMatchObject({ transport: "chathub", streamHubVariants: ["feature.enableFluxV4"] });
    expect(models.get("claude-sonnet-4.6")).toMatchObject({ transport: "chathub", scenario: "OfficeWebIncludedCopilot" });
  });
});

describe("loadNativeModels — user override", () => {
  it("deep-merges a partial row per model over the defaults", () => {
    const override = tmpFile("native-models.json", JSON.stringify({ models: { "claude-opus-4.8": { transport: "streamhub" } } }));
    const models = loadNativeModels({ env: {}, overridePath: override });
    // Only transport changed; the other fields come from the shipped defaults.
    expect(models.get("claude-opus-4.8")).toEqual({
      transport: "streamhub",
      scenario: "OfficeWebIncludedCopilot",
      licenseType: "Starter",
      streamHubVariants: [],
      continuationHint: true,
    });
    // An untouched model keeps its default.
    expect(models.get("gpt-6-sol")?.transport).toBe("chathub");
  });

  it("reads the override path from M365_NATIVE_MODELS_FILE", () => {
    const override = tmpFile("custom.json", JSON.stringify({ models: { "claude-opus-4.8": { scenario: "OfficeWebPaidCopilot", licenseType: "Premium" } } }));
    const models = loadNativeModels({ env: { M365_NATIVE_MODELS_FILE: override } });
    expect(models.get("claude-opus-4.8")).toMatchObject({ scenario: "OfficeWebPaidCopilot", licenseType: "Premium" });
  });

  it("accepts a new model only when the merged row is complete", () => {
    const override = tmpFile("native-models.json", JSON.stringify({
      models: { "mymodel": { transport: "chathub", scenario: "S", licenseType: "L", streamHubVariants: [], continuationHint: false } },
    }));
    const models = loadNativeModels({ env: {}, overridePath: override });
    expect(models.get("mymodel")).toMatchObject({ transport: "chathub", scenario: "S" });
  });
});

describe("loadNativeModels — defaults block", () => {
  it("fills every model row from the shipped defaults, model fields win", () => {
    const shipped = tmpFile("native-models.json", JSON.stringify({
      defaults: { transport: "chathub", scenario: "Inc", licenseType: "Starter", streamHubVariants: [], continuationHint: false },
      models: { a: {}, b: { scenario: "Paid", licenseType: "Premium" } },
    }));
    const models = loadNativeModels({ env: {}, defaultsPath: shipped, overridePath: "/nonexistent.json" });
    expect(models.get("a")).toEqual({ transport: "chathub", scenario: "Inc", licenseType: "Starter", streamHubVariants: [], continuationHint: false });
    expect(models.get("b")).toMatchObject({ transport: "chathub", scenario: "Paid", licenseType: "Premium" });
  });

  it("applies user defaults to every model, below that model's own fields", () => {
    const shipped = tmpFile("native-models.json", JSON.stringify({
      defaults: { transport: "chathub", scenario: "Inc", licenseType: "Starter", streamHubVariants: [], continuationHint: false },
      models: { a: {}, b: { transport: "chathub" } },
    }));
    const user = tmpFile("user.json", JSON.stringify({ defaults: { transport: "streamhub" }, models: { c: {} } }));
    const models = loadNativeModels({ env: {}, defaultsPath: shipped, overridePath: user });
    expect(models.get("a")?.transport).toBe("streamhub");
    // A shipped per-model field is more specific than a user default.
    expect(models.get("b")?.transport).toBe("chathub");
    // A user-added model needs only what differs from the defaults.
    expect(models.get("c")).toMatchObject({ transport: "streamhub", scenario: "Inc" });
  });

  it("ships with a defaults block and lean model rows", () => {
    const models = loadNativeModels({ env: {}, overridePath: "/nonexistent.json" });
    expect(models.get("claude-sonnet-4.6")).toEqual({ transport: "chathub", scenario: "OfficeWebIncludedCopilot", licenseType: "Starter", streamHubVariants: [], continuationHint: false });
    expect(models.get("claude-opus-5.5")).toMatchObject({ scenario: "OfficeWebPaidCopilot", licenseType: "Premium", continuationHint: true });
  });
});

describe("loadNativeModels — fail closed", () => {
  it("throws naming the file on invalid JSON", () => {
    const override = tmpFile("native-models.json", "{ not json");
    expect(() => loadNativeModels({ env: {}, overridePath: override })).toThrow(/native-models.json/);
  });

  it("throws naming the field on a bad enum value", () => {
    const override = tmpFile("native-models.json", JSON.stringify({ models: { "claude-opus-4.8": { transport: "webhub" } } }));
    expect(() => loadNativeModels({ env: {}, overridePath: override })).toThrow(/transport/);
  });

  it("throws when a merged row is still incomplete", () => {
    const shipped = tmpFile("native-models.json", JSON.stringify({ models: { "newmodel": { transport: "chathub" } } }));
    expect(() => loadNativeModels({ env: {}, defaultsPath: shipped, overridePath: "/nonexistent.json" })).toThrow(/newmodel/);
  });

  it("throws naming the shipped file when it is missing or invalid", () => {
    expect(() => loadNativeModels({ env: {}, defaultsPath: "/nope/native-models.json", overridePath: "/nonexistent.json" })).toThrow(/nope\/native-models.json/);
  });
});

describe("nativeModelConfig", () => {
  it("returns the row for a model (by base id), undefined for an unconfigured one", () => {
    expect(nativeModelConfig("claude-opus-4.8", { env: {}, overridePath: "/nonexistent.json" })).toMatchObject({ transport: "chathub", continuationHint: true });
    expect(nativeModelConfig("gpt-6.2-sol-substrate", { env: {}, overridePath: "/nonexistent.json" })?.scenario).toBe("OfficeWebPaidCopilot");
    expect(nativeModelConfig("some-unlisted-model", { env: {}, overridePath: "/nonexistent.json" })).toBeUndefined();
  });
});

describe("shippedNativeModelsPath", () => {
  it("points at the tracked config/native-models.json", () => {
    expect(SHIPPED).toMatch(/config[/\\]native-models\.json$/);
  });
});
