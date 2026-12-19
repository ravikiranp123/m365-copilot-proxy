import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatModelsPayload, buildModelsPayload, createApp } from "./index.js";

const approved = {
  allowCredits: false,
  allowMetered: true,
  routes: {
    "claude-opus-4.8": { transport: "streamhub", scenario: "included", agent: "native" },
    "claude-opus-5.5": { transport: "streamhub", scenario: "paid", agent: "native" },
  },
  rules: [
    { allow: { model: "claude-opus-4.8", transport: "streamhub", scenario: "included", agent: "native" } },
    { allow: { model: "claude-opus-5.5", transport: "streamhub", scenario: "paid", agent: "native" } },
  ],
};

afterEach(() => vi.unstubAllEnvs());

function configure() {
  vi.stubEnv("M365_MODEL_POLICY", JSON.stringify(approved));
  vi.stubEnv("M365_BACKENDS", "chat");
  vi.stubEnv("M365_LIST_ROUTE_VARIANTS", "1");
}

describe("policy-filtered model discovery", () => {
  it("advertises bare ids accepted through their approved default routes", () => {
    configure();
    expect(new Set(buildChatModelsPayload().data.map(model => model.id))).toEqual(new Set([
      "claude-opus-5.5", "claude-opus-4.8",
    ]));
  });

  it("applies the same restrictions to decorated Chat catalog entries", async () => {
    configure();
    const payload = await buildModelsPayload();
    const ids = payload.data.map(model => model.id);
    expect(ids).toContain("claude-opus-4.8");
    expect(ids).toContain("claude-opus-5.5");
    expect(ids.some(id => id.startsWith("claude-opus-4.8("))).toBe(true);
    expect(ids.every(id => /^claude-opus-(4\.8|5\.5)(\(|$)/.test(id))).toBe(true);
  });

  it("labels effective paid and included scenarios without changing request ids", async () => {
    configure();
    const payload = await buildModelsPayload();
    expect(payload.data.find(model => model.id === "claude-opus-5.5")).toMatchObject({
      id: "claude-opus-5.5", name: "claude-opus-5.5 [paid scenario]", x_m365_scenario: "paid",
    });
    expect(payload.data.find(model => model.id === "claude-opus-4.8")).toMatchObject({
      id: "claude-opus-4.8", name: "claude-opus-4.8 [included scenario]", x_m365_scenario: "included",
    });
    expect(payload.data.filter(model => model.id.includes("(")).every(model => typeof model.name === "string" && model.name.includes("scenario]"))).toBe(true);
  });

  it("rejects an unapproved scenario or transport before contacting upstream", async () => {
    configure();
    const app = createApp();
    for (const model of ["claude-opus-4.8-streamhub-native-paid", "claude-opus-5.5-chathub-native-paid", "claude-auto"]) {
      const response = await app.fetch(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }] }),
      }));
      expect(response.status).toBe(403);
      expect((await response.json()).error.code).toBe("model_not_permitted");
    }
  });
});
