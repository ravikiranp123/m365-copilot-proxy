import { afterEach, describe, expect, it, vi } from "vitest";
import { streamHubVariants } from "./session.js";

const extras = (model?: string) => streamHubVariants(model).split(",").slice(streamHubVariants().split(",").length);

describe("streamHubVariants", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("adds per-model variants only to the named base model", () => {
    vi.stubEnv("M365_STREAMHUB_EXTRA_VARIANTS", "");
    vi.stubEnv("M365_STREAMHUB_MODEL_VARIANTS", "gpt-6-sol=feature.enableFluxV4; claude-opus-4.8=a | b");
    expect(extras("gpt-6-sol")).toEqual(["feature.enableFluxV4"]);
    expect(extras("claude-opus-4.8")).toEqual(["a", "b"]);
    expect(extras("claude-sonnet-4.6")).toEqual([]);
    expect(extras("gpt-6-sol-mini")).toEqual([]);
  });

  it("appends per-model variants after the global extras", () => {
    vi.stubEnv("M365_STREAMHUB_EXTRA_VARIANTS", "g1");
    vi.stubEnv("M365_STREAMHUB_MODEL_VARIANTS", "gpt-6-sol=m1");
    const base = streamHubVariants().split(",");
    expect(base.at(-1)).toBe("g1");
    expect(streamHubVariants("gpt-6-sol").split(",").slice(base.length)).toEqual(["m1"]);
  });
});
