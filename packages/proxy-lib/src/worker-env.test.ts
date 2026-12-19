import { describe, expect, it } from "vitest";
import { buildManagedGatewayEnv, buildManagedWorkerEnv, managedBaseEnvFrom } from "./worker-env.js";

describe("shared-key environment isolation", () => {
  const inherited = {
    M365_PROXY_KEY_FILE: "/run/secrets/harness-key",
    M365_PROXY_KEY: "inherited-direct-key",
    M365_USER_POOL_PASSWORD: "account-pool-password",
    OPENAI_API_KEY: "unrelated-secret",
  };
  it("passes an explicitly configured key file only to the gateway", () => {
    const base = managedBaseEnvFrom({}, inherited, true);
    const gateway = buildManagedGatewayEnv("/profiles.json", 4141, "auto", "/gateway", base);
    expect(gateway.M365_PROXY_KEY_FILE).toBe(inherited.M365_PROXY_KEY_FILE);
    expect(gateway.M365_PROXY_KEY).toBeUndefined();
    expect(gateway.OPENAI_API_KEY).toBeUndefined();
    const worker = buildManagedWorkerEnv("ato", { port: 4142, dataDir: "/worker" }, "/profiles.json", base);
    expect(worker.M365_PROXY_KEY_FILE).toBeFalsy();
    expect(worker.M365_PROXY_KEY).toBeFalsy();
    expect(worker.M365_USER_POOL_PASSWORD).toBeFalsy();
    expect(worker.HOST).toBe("127.0.0.1");
  });
  it("keeps default bases secret-free and gives process config precedence over dotenv", () => {
    expect(managedBaseEnvFrom(inherited, {})).not.toHaveProperty("M365_PROXY_KEY_FILE");
    expect(managedBaseEnvFrom({ M365_PROXY_KEY_FILE: "/dotenv/key" }, inherited, true).M365_PROXY_KEY_FILE)
      .toBe(inherited.M365_PROXY_KEY_FILE);
  });
  it("does not allow profile env to turn on public API-key auth for private readiness", () => {
    const worker = buildManagedWorkerEnv("ato", {
      port: 4142, dataDir: "/worker", env: { ...inherited, M365_NATIVE_MCP_AGENT_ID: "native-agent" },
    }, "/profiles.json", {});
    expect(worker.M365_PROXY_KEY_FILE).toBeFalsy();
    expect(worker.M365_PROXY_KEY).toBeFalsy();
    expect(worker.M365_NATIVE_MCP_AGENT_ID).toBe("native-agent");
    expect(worker.M365_ROLE).toBe("worker");
  });
});
