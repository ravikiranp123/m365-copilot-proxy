import { afterEach, describe, expect, it, vi } from "vitest";
import { baseNativeModelId, nativeModelSettings } from "./native-model-settings.js";

describe("baseNativeModelId", () => {
  it("strips the route suffix and the runtime -substrate suffix", () => {
    expect(baseNativeModelId("gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(baseNativeModelId("gpt-6.2-sol-substrate")).toBe("gpt-6.2-sol");
    expect(baseNativeModelId("gpt-6.2-sol(chat)_272k")).toBe("gpt-6.2-sol");
    expect(baseNativeModelId("GPT-6-Sol")).toBe("gpt-6-sol");
  });
});

describe("nativeModelSettings table", () => {
  it("gives the GPT-6 Sol family the FluxV4 variant and no continuation hint", () => {
    for (const m of ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-sol-substrate"]) {
      expect(nativeModelSettings(m)).toEqual({
        streamHubVariants: ["feature.enableFluxV4"],
        continuationHint: false,
      });
    }
  });
  it("gives the Opus rows the continuation hint and no variants", () => {
    for (const m of ["claude-opus-4.8", "claude-opus-5.5"]) {
      expect(nativeModelSettings(m)).toEqual({ streamHubVariants: [], continuationHint: true });
    }
  });
  it("gives Sonnet and unknown models nothing", () => {
    for (const m of ["claude-sonnet-4.6", "claude-sonnet-5.5", "some-unknown-model"]) {
      expect(nativeModelSettings(m)).toEqual({ streamHubVariants: [], continuationHint: false });
    }
  });
});

describe("M365_STREAMHUB_MODEL_VARIANTS override", () => {
  afterEach(() => vi.restoreAllMocks());

  it("replaces a row's variants", () => {
    const env = { M365_STREAMHUB_MODEL_VARIANTS: '{"gpt-6-sol":["feature.other"]}' };
    expect(nativeModelSettings("gpt-6-sol", env).streamHubVariants).toEqual(["feature.other"]);
  });
  it("clears a row's variants with an empty array", () => {
    const env = { M365_STREAMHUB_MODEL_VARIANTS: '{"gpt-6-sol":[]}' };
    expect(nativeModelSettings("gpt-6-sol", env).streamHubVariants).toEqual([]);
  });
  it("adds variants to a model that had none, leaving the hint unchanged", () => {
    const env = { M365_STREAMHUB_MODEL_VARIANTS: '{"claude-opus-4.8":["feature.enableFluxV4"]}' };
    const s = nativeModelSettings("claude-opus-4.8", env);
    expect(s.streamHubVariants).toEqual(["feature.enableFluxV4"]);
    expect(s.continuationHint).toBe(true);
  });
  it("matches the override key by base id", () => {
    const env = { M365_STREAMHUB_MODEL_VARIANTS: '{"gpt-6.2-sol":["feature.x"]}' };
    expect(nativeModelSettings("gpt-6.2-sol-substrate", env).streamHubVariants).toEqual(["feature.x"]);
  });
  it("ignores an invalid override entirely and warns once", () => {
    const warn = vi.fn();
    const env = { M365_STREAMHUB_MODEL_VARIANTS: "{not json" };
    // Invalid JSON: the table row still applies, no partial.
    expect(nativeModelSettings("gpt-6-sol", env, warn).streamHubVariants).toEqual(["feature.enableFluxV4"]);
    nativeModelSettings("gpt-6-sol", env, warn);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it("ignores an override whose value is not a string array", () => {
    const warn = vi.fn();
    const env = { M365_STREAMHUB_MODEL_VARIANTS: '{"gpt-6-sol":"feature.x"}' };
    expect(nativeModelSettings("gpt-6-sol", env, warn).streamHubVariants).toEqual(["feature.enableFluxV4"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
