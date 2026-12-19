import { describe, expect, it } from "vitest";
import { costTier, parseModelPolicy, applyDefaultRoute, policyAllows, filterCatalog } from "./model-policy.js";

const policy = (obj: unknown) => parseModelPolicy({ M365_MODEL_POLICY: JSON.stringify(obj) });

describe("costTier", () => {
  it("free for unmetered, metered for paid Opus/Sonnet, credit for Astra", () => {
    expect(costTier("claude-opus-4.8")).toBe("free");
    expect(costTier("claude-sonnet-5")).toBe("free");
    expect(costTier("claude-opus-5.5", "paid")).toBe("metered");
    expect(costTier("claude-sonnet-5.5", "paid")).toBe("metered");
    expect(costTier("gpt-6.2-astra")).toBe("credit");
  });
  it("Fable is credit on every scenario (its free routes are a GPT-5 impostor)", () => {
    expect(costTier("claude-fable")).toBe("credit");
    expect(costTier("claude-fable", "included")).toBe("credit");
    expect(costTier("claude-fable", "paid")).toBe("credit");
  });
});

describe("parseModelPolicy", () => {
  it("defaults are credit-safe: allowCredits false, allowMetered true", () => {
    expect(parseModelPolicy({})).toEqual({ allowCredits: false, allowMetered: true, rules: [], routes: {} });
  });
  it("reads the M365_MODEL_POLICY JSON", () => {
    const p = policy({ allowCredits: true, rules: [{ deny: { tier: "credit" } }], routes: { "claude-auto": { transport: "streamhub", scenario: "paid" } } });
    expect(p.allowCredits).toBe(true);
    expect(p.rules).toEqual([{ deny: { tier: "credit" } }]);
    expect(p.routes["claude-auto"]).toEqual({ transport: "streamhub", scenario: "paid" });
  });
  it("falls back to the credit-safe default on malformed JSON", () => {
    expect(parseModelPolicy({ M365_MODEL_POLICY: "{not json" })).toEqual({ allowCredits: false, allowMetered: true, rules: [], routes: {} });
  });
});

describe("applyDefaultRoute", () => {
  const p = policy({ routes: { "claude-auto": { transport: "streamhub", scenario: "paid" }, "claude-opus-5.5": { scenario: "paid" } } });
  it("builds the suffixed id from a bare request", () => {
    expect(applyDefaultRoute("claude-auto", p)).toBe("claude-auto-streamhub-paid");
    expect(applyDefaultRoute("claude-opus-5.5", p)).toBe("claude-opus-5.5-paid");
  });
  it("leaves an already-suffixed id and an unmapped model untouched", () => {
    expect(applyDefaultRoute("claude-auto-chathub", p)).toBe("claude-auto-chathub");
    expect(applyDefaultRoute("gpt-6-sol", p)).toBe("gpt-6-sol");
  });
  it("never converts a credit-billed runtime request into a Chat route", () => {
    expect(applyDefaultRoute("claude-opus-5.5(cowork)", p)).toBe("claude-opus-5.5(cowork)");
    expect(applyDefaultRoute("claude-opus-5.5(code)", p)).toBe("claude-opus-5.5(code)");
  });
});

describe("policyAllows", () => {
  it("deny rule matches on decomposed axes (transport-specific)", () => {
    const p = policy({ allowCredits: true, rules: [{ deny: { model: "claude-opus-5.5", transport: "chathub" } }] });
    expect(policyAllows("claude-opus-5.5-chathub-native-paid", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-5.5-streamhub-native-paid", p).allowed).toBe(true);
  });
  it("deny by tier blocks all credit routes", () => {
    const p = policy({ allowCredits: true, rules: [{ deny: { tier: "credit" } }] });
    expect(policyAllows("gpt-6.2-astra", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(true);
  });
  it("allowCredits=false (default) filters credit but never metered", () => {
    const p = parseModelPolicy({});
    expect(policyAllows("gpt-6.2-astra", p).allowed).toBe(false);
    expect(policyAllows("claude-fable-chathub-agentless-included", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-5.5-chathub-agentless-paid", p).allowed).toBe(true); // metered, kept
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(true);
  });
  it("allowMetered=false blocks daily-budget routes", () => {
    const p = policy({ allowMetered: false });
    expect(policyAllows("claude-opus-5.5-chathub-agentless-paid", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(true);
  });
  it("allow rules require a match", () => {
    const p = policy({ allowCredits: true, rules: [{ allow: { model: "gpt-6*" } }] });
    expect(policyAllows("gpt-6-sol", p).allowed).toBe(true);
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(false);
  });
  it("deny wins over allow", () => {
    const p = policy({ allowCredits: true, rules: [{ allow: { model: "gpt-6*" } }, { deny: { model: "gpt-6-think-deeper" } }] });
    expect(policyAllows("gpt-6-sol", p).allowed).toBe(true);
    expect(policyAllows("gpt-6-think-deeper", p).allowed).toBe(false);
  });
});

describe("filterCatalog", () => {
  it("drops credit-tier and denied ids under the default policy", () => {
    const p = policy({ rules: [{ deny: { model: "*-think-deeper" } }] });
    const ids = ["claude-opus-4.8", "gpt-6.2-astra", "gpt-6-think-deeper", "gpt-6-sol"];
    expect(filterCatalog(ids, p)).toEqual(["claude-opus-4.8", "gpt-6-sol"]);
  });
  it("keeps bare ids whose default routes are allowed, but rejects unapproved combinations", () => {
    const p = policy({
      routes: { "claude-opus-4.8": { transport: "streamhub", agent: "native", scenario: "included" } },
      rules: [{ allow: { model: "claude-opus-4.8", transport: "streamhub", agent: "native", scenario: "included" } }],
    });
    expect(filterCatalog([
      "claude-opus-4.8", "claude-opus-4.8-streamhub-native-included",
      "claude-opus-4.8-chathub-native-included", "claude-opus-4.8-streamhub-native-paid",
      "claude-opus-5.5", "claude-auto", "claude-opus-4.8(cowork)",
    ], p)).toEqual(["claude-opus-4.8", "claude-opus-4.8-streamhub-native-included"]);
  });
});
