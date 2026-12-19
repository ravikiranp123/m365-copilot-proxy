import { describe, expect, it } from "vitest";
import type { ProfileRegistry } from "@m365-copilot/proxy-lib";
import { ManagedWorkerReadinessClient } from "./managed-readiness.js";
import { discoverManagedModels } from "./managed-models.js";

const opusRoute = { transport: "streamhub" as const, agent: "native" as const, scenario: "included" as const };
const registry: ProfileRegistry = {
  profiles: {
    first: { port: 4101, modelPolicy: { routes: { "claude-opus-4.8": opusRoute }, rules: [{ allow: { model: "claude-opus-4.8", ...opusRoute } }] } },
    second: { port: 4102 },
    stopped: { port: 4103 },
    pending: { port: 4104 },
    recharging: { port: 4105 },
    disabled: { port: 4106 },
  },
};

function fixture(options: { stoppedSecond?: boolean; badCatalog?: boolean } = {}) {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(`${url.port}${url.pathname}`);
    const name = Object.entries(registry.profiles).find(([, p]) => p.port === Number(url.port))![0];
    if (name === "stopped" || (name === "second" && options.stoppedSecond)) throw new Error("connection refused");
    if (url.pathname === "/_internal/readiness") return Response.json({
      profile: name, authReady: name !== "pending",
      recharge: { account: String(url.port).padStart(64, "0"), waitMs: name === "recharging" ? 60_000 : 0 },
      capabilities: { backends: ["chat"], models: name === "first" ? ["claude-opus-4.8", "claude-auto"] : ["claude-opus-4.8", "claude-sonnet-4.6"] },
    });
    if (new Headers(init?.headers).get("x-m365-internal-profile") !== name) return new Response("wrong profile", { status: 403 });
    if (options.badCatalog && name === "second") return Response.json({ object: "list", data: [{ id: 123 }] });
    const ids = name === "first"
      ? ["claude-opus-4.8", "claude-auto", "claude-opus-4.8-streamhub-native-paid", "claude-opus-4.8(chat)_640k"]
      : ["claude-opus-4.8", "claude-sonnet-4.6", "unknown"];
    return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model", created: 0, owned_by: "microsoft", context_window: 640_000 })) });
  };
  const readiness = new ManagedWorkerReadinessClient({ fetcher, maxAgeMs: 0, maxStaleMs: 0 });
  return { fetcher, readiness, requests };
}

const enabled = (name: string) => name !== "disabled";

describe("managed model discovery", () => {
  it("unions only ready workers' approved models, preserving metadata without duplicate ids", async () => {
    const f = fixture();
    const result = await discoverManagedModels(registry, "auto", f.readiness, enabled, f.fetcher);
    expect(result.data.map(model => model.id)).toEqual(["claude-opus-4.8", "claude-sonnet-4.6"]);
    expect(result.data[0].context_window).toBe(640_000);
    expect(f.requests).not.toContain("4106/_internal/readiness");
    expect(f.requests.filter(path => path.endsWith("/_internal/models"))).toEqual(["4101/_internal/models", "4102/_internal/models"]);
  });

  it("prefixes only models actually offered by each worker in fixed mode", async () => {
    const f = fixture();
    const result = await discoverManagedModels(registry, "fixed", f.readiness, enabled, f.fetcher);
    expect(result.data.map(model => model.id)).toEqual(["first/claude-opus-4.8", "second/claude-opus-4.8", "second/claude-sonnet-4.6"]);
    expect(result.data[0].owned_by).toBe("microsoft/first");
  });

  it("removes a stopped worker's exclusive models rather than advertising the static catalog", async () => {
    const f = fixture({ stoppedSecond: true });
    const result = await discoverManagedModels(registry, "auto", f.readiness, enabled, f.fetcher);
    expect(result.data.map(model => model.id)).toEqual(["claude-opus-4.8"]);
  });

  it("ignores malformed discovery from an otherwise ready worker", async () => {
    const f = fixture({ badCatalog: true });
    const result = await discoverManagedModels(registry, "auto", f.readiness, enabled, f.fetcher);
    expect(result.data.map(model => model.id)).toEqual(["claude-opus-4.8"]);
  });

  it("returns an empty catalog when no worker is enabled or configured", async () => {
    const f = fixture();
    expect(await discoverManagedModels(registry, "auto", f.readiness, () => false, f.fetcher)).toEqual({ object: "list", data: [] });
    expect(await discoverManagedModels({ profiles: {} }, "fixed", f.readiness, enabled, f.fetcher)).toEqual({ object: "list", data: [] });
    expect(f.requests).toEqual([]);
  });
});
