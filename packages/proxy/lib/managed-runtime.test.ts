import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadManagedRuntime } from "./managed-runtime.js";

let directory = "";

async function registryFile(): Promise<string> {
  directory = await mkdtemp(join(tmpdir(), "m365-managed-runtime-"));
  const path = join(directory, "profiles.json");
  await writeFile(path, JSON.stringify({
    routing: { port: 4140 },
    profiles: {
      included: { port: 4141, models: ["gpt-5.5"] },
      premium: { port: 4142, models: ["gpt-5.5", "gpt-6.1-sol"] },
    },
  }));
  return path;
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = "";
});

describe("loadManagedRuntime", () => {
  it("preserves legacy startup when no managed role is selected", () => {
    expect(loadManagedRuntime({})).toEqual({ role: "legacy" });
    expect(loadManagedRuntime({ M365_ROUTING_MODE: "invalid" })).toEqual({ role: "legacy" });
  });
  it("requires configured routing and supports fixed and auto gateway overrides without credentials", async () => {
    const path = await registryFile();
    expect(() => loadManagedRuntime({ M365_ROLE: "gateway" })).toThrow(/M365_PROFILES_FILE/);
    const withoutRouting = join(directory, "without-routing.json");
    await writeFile(withoutRouting, JSON.stringify({ profiles: { included: { port: 4141, models: ["gpt-5.5"] } } }));
    expect(() => loadManagedRuntime({ M365_ROLE: "gateway", M365_PROFILES_FILE: withoutRouting, M365_BACKENDS: "chat", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1" })).toThrow(/requires managed routing configuration/);
    const env = { M365_ROLE: "gateway", M365_PROFILES_FILE: path, M365_BACKENDS: "chat", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1" };
    expect(loadManagedRuntime(env)).toMatchObject({ role: "gateway", registry: { routing: { mode: "auto", port: 4140 } } });
    expect(loadManagedRuntime({ ...env, M365_ROUTING_MODE: "fixed" })).toMatchObject({ registry: { routing: { mode: "fixed" } } });
    for (const mode of ["", "automatic", "Fixed"]) {
      expect(() => loadManagedRuntime({ ...env, M365_ROUTING_MODE: mode })).toThrow(/M365_ROUTING_MODE/);
    }
    expect(() => loadManagedRuntime({ ...env, HOST: "0.0.0.0" })).toThrow(/HOST=NITRO_HOST/);
    expect(() => loadManagedRuntime({ ...env, NITRO_HOST: "0.0.0.0" })).toThrow(/HOST=NITRO_HOST/);
    expect(() => loadManagedRuntime({ ...env, NITRO_HOST: undefined })).toThrow(/HOST=NITRO_HOST/);
  });
  it("requires a loopback StreamHub or Chathub worker whose identity and port match the registry", async () => {
    const path = await registryFile();
    const valid = {
      M365_ROLE: "worker",
      M365_PROFILES_FILE: path,
      M365_BACKENDS: "chat",
      M365_PROFILE: "premium",
      PORT: "4142",
      HOST: "127.0.0.1",
      M365_TRANSPORT: "streamhub",
      NITRO_HOST: "127.0.0.1",
    };
    expect(loadManagedRuntime(valid)).toMatchObject({ role: "worker", profile: "premium", port: 4142 });
    expect(loadManagedRuntime({ ...valid, M365_TRANSPORT: "chathub" })).toMatchObject({
      role: "worker",
      profile: "premium",
      port: 4142,
    });
    expect(() => loadManagedRuntime({ ...valid, PORT: "4141" })).toThrow(/does not match profile/);
    expect(() => loadManagedRuntime({ ...valid, HOST: "0.0.0.0" })).toThrow(/HOST=NITRO_HOST/);
    expect(() => loadManagedRuntime({ ...valid, NITRO_HOST: "0.0.0.0" })).toThrow(/HOST=NITRO_HOST/);
    expect(() => loadManagedRuntime({ ...valid, HOST: undefined })).toThrow(/HOST=NITRO_HOST/);
    for (const bad of ["ws", "", undefined]) {
      expect(() => loadManagedRuntime({ ...valid, M365_TRANSPORT: bad })).toThrow(/M365_TRANSPORT/);
    }
    expect(() => loadManagedRuntime({ ...valid, M365_BACKENDS: "chat,cowork" })).toThrow(/M365_BACKENDS/);
  });

  it("rejects unknown runtime roles", () => {
    expect(() => loadManagedRuntime({ M365_ROLE: "automatic" })).toThrow(/M365_ROLE/);
  });

});
