import { describe, expect, it } from "vitest";
import { costTier, parseModelPolicy, applyDefaultRoute, policyAllows, filterCatalog } from "./model-policy.js";

describe("costTier", () => {
  it("free for unmetered models, metered for paid Opus/Sonnet, credit for Astra", () => {
    expect(costTier("claude-opus-4.8")).toBe("free");
    expect(costTier("claude-sonnet-5")).toBe("free");
    expect(costTier("claude-opus-5.5", "paid")).toBe("metered");
    expect(costTier("claude-sonnet-5.5", "paid")).toBe("metered");
    expect(costTier("gpt-6.2-astra")).toBe("credit");
    expect(costTier("gpt-6.3-astra")).toBe("credit");
  });
  it("Fable is free on included, credit on paid (scenario-dependent)", () => {
    expect(costTier("claude-fable", "included")).toBe("free");
    expect(costTier("claude-fable", "paid")).toBe("credit");
    expect(costTier("claude-fable")).toBe("free");
  });
});

describe("parseModelPolicy", () => {
  it("defaults permissive; reads M365_MODEL_* env", () => {
    expect(parseModelPolicy({})).toEqual({ allowCredits: true, allowMetered: true, deny: [], allow: [], routes: {} });
    const p = parseModelPolicy({
      M365_ALLOW_CREDITS: "0",
      M365_MODEL_DENY: "*-astra*, claude-opus-5.5-chathub-*",
      M365_MODEL_ROUTES: "claude-auto=streamhub, claude-opus-5.5=streamhub-agentless-paid",
    });
    expect(p.allowCredits).toBe(false);
    expect(p.deny).toEqual(["*-astra*", "claude-opus-5.5-chathub-*"]);
    expect(p.routes).toEqual({ "claude-auto": "streamhub", "claude-opus-5.5": "streamhub-agentless-paid" });
  });
});

describe("applyDefaultRoute", () => {
  const policy = parseModelPolicy({ M365_MODEL_ROUTES: "claude-auto=streamhub,claude-opus-5.5=streamhub-agentless-paid" });
  it("adds the profile's default suffix to a bare id", () => {
    expect(applyDefaultRoute("claude-auto", policy)).toBe("claude-auto-streamhub");
    expect(applyDefaultRoute("claude-opus-5.5", policy)).toBe("claude-opus-5.5-streamhub-agentless-paid");
  });
  it("leaves an id the requester already suffixed, and an unmapped model, untouched", () => {
    expect(applyDefaultRoute("claude-auto-chathub", policy)).toBe("claude-auto-chathub");
    expect(applyDefaultRoute("gpt-6-sol", policy)).toBe("gpt-6-sol");
  });
});

describe("policyAllows", () => {
  it("denies by full-route glob (transport-specific)", () => {
    const p = parseModelPolicy({ M365_MODEL_DENY: "claude-opus-5.5-chathub-*" });
    expect(policyAllows("claude-opus-5.5-chathub-native-paid", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-5.5-streamhub-native-paid", p).allowed).toBe(true);
  });
  it("filters credit tier when allowCredits=0, but never metered", () => {
    const p = parseModelPolicy({ M365_ALLOW_CREDITS: "0" });
    expect(policyAllows("gpt-6.2-astra", p).allowed).toBe(false);
    expect(policyAllows("claude-fable-streamhub-agentless-paid", p).allowed).toBe(false);
    expect(policyAllows("claude-fable-chathub-agentless-included", p).allowed).toBe(true); // free on included
    expect(policyAllows("claude-opus-5.5-chathub-agentless-paid", p).allowed).toBe(true); // metered, not credit
  });
  it("allowMetered=0 blocks daily-budget routes", () => {
    const p = parseModelPolicy({ M365_ALLOW_METERED: "0" });
    expect(policyAllows("claude-opus-5.5-chathub-agentless-paid", p).allowed).toBe(false);
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(true);
  });
  it("allowlist requires a match", () => {
    const p = parseModelPolicy({ M365_MODEL_ALLOW: "gpt-6*" });
    expect(policyAllows("gpt-6-sol", p).allowed).toBe(true);
    expect(policyAllows("claude-opus-4.8", p).allowed).toBe(false);
  });
});

describe("filterCatalog", () => {
  it("drops denied and credit-tier ids", () => {
    const p = parseModelPolicy({ M365_ALLOW_CREDITS: "0", M365_MODEL_DENY: "*-think-deeper*" });
    const ids = ["claude-opus-4.8", "gpt-6.2-astra", "gpt-6-think-deeper", "gpt-6-sol"];
    expect(filterCatalog(ids, p)).toEqual(["claude-opus-4.8", "gpt-6-sol"]);
  });
});
