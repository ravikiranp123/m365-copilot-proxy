import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProfileFailurePolicy,
  ProfileHealthStore,
  ProfileScheduler,
  loadProfileRegistry,
} from "@m365-copilot/proxy-lib";
import { ManagedAutoPlacement } from "./managed-auto-placement.js";
import { ManagedWorkerReadinessClient } from "./managed-readiness.js";
import { ManagedUserPoolProvisioner, loadUserPoolConfig } from "./managed-user-pool.js";

describe("ManagedUserPoolProvisioner and auto-placement", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
    vi.unstubAllEnvs();
  });

  it("adds and starts a new CSV worker on exhaustion, coalesces bursts, skips failed rows, and balances", async () => {
    dir = await mkdtemp(join(tmpdir(), "m365-user-pool-e2e-"));
    vi.stubEnv("HOME", dir);
    const profilesFile = join(dir, "profiles.json");
    const csvPath = join(dir, "users.csv");
    const stateFile = join(dir, "state.json");
    const oldDataDir = join(dir, "ato");

    await writeFile(profilesFile, JSON.stringify({
      routing: { mode: "auto", port: 4141 },
      profiles: { ato: { port: 4142, dataDir: oldDataDir } },
    }, null, 2));
    await writeFile(csvPath, [
      "email",
      "bad@example.com",
      "good1@example.com",
      "good2@example.com",
    ].join("\n"));

    const readinessByPort = new Map<number, { status: number; body: Record<string, unknown> }>([
      [4142, {
        status: 200,
        body: {
          profile: "ato",
          authReady: true,
          recharge: { account: "a".repeat(64), waitMs: 60_000 },
          budget: { remaining: 0, capacity: 100, reserve: 20 },
          capabilities: { backends: ["chat"], models: ["gpt-5.5", "gpt-6.3-astra"] },
        },
      }],
    ]);

    let fakeNow = 1_000_000;
    const readiness = new ManagedWorkerReadinessClient({
      maxAgeMs: 0,
      now: () => fakeNow,
      fetcher: async (input) => {
        const port = Number(new URL(String(input)).port);
        const entry = readinessByPort.get(port);
        if (!entry) return new Response("not found", { status: 404 });
        return Response.json(entry.body, { status: entry.status });
      },
    });

    const spawns: Array<{ name: string; email: string; port: number; secretsFile: string }> = [];
    const provisioner = new ManagedUserPoolProvisioner({
      readiness,
      entry: join(dir, "unused.mjs"),
      env: () => ({
        M365_PROFILES_FILE: profilesFile,
        M365_USER_POOL_CSV: csvPath,
        M365_USER_POOL_PASSWORD: "shared-pass",
        M365_USER_POOL_STATE_FILE: stateFile,
        M365_USER_POOL_MAX_WORKERS: "5",
        M365_USER_POOL_LOW_WATERMARK: "10",
        M365_USER_POOL_BOOT_TIMEOUT_MS: "2000",
      }),
      spawnWorker: async ({ name, profile, env }) => {
        const secrets = JSON.parse(await readFile(env.M365_SECRETS_FILE, "utf8")) as { email: string; password: string };
        expect(secrets.password).toBe("shared-pass");
        spawns.push({ name, email: secrets.email, port: profile.port, secretsFile: env.M365_SECRETS_FILE });
        if (secrets.email === "bad@example.com") {
          return { pid: 9991, exited: Promise.resolve(1), stop: async () => {} };
        }
        readinessByPort.set(profile.port, {
          status: 200,
          body: {
            profile: name,
            authReady: true,
            recharge: { account: "b".repeat(64), waitMs: 0 },
            budget: { remaining: 80, capacity: 100, reserve: 20 },
            capabilities: { backends: ["chat"], models: ["gpt-5.5", "gpt-6.3-astra"] },
          },
        });
        return { pid: 9992, exited: new Promise(() => {}), stop: async () => {} };
      },
    });

    const health = new ProfileHealthStore();
    const placement = new ManagedAutoPlacement({
      readiness,
      health,
      scheduler: new ProfileScheduler(),
      failurePolicy: new ProfileFailurePolicy(),
      capacity: 2,
      lowWatermark: () => provisioner.lowWatermark,
    });

    // All existing workers are recharging -> none-eligible
    const initial = await placement.placeNewThread({
      profiles: [{ profile: "ato", port: 4142 }],
      model: "gpt-6.3-astra",
    });
    expect(initial.kind).toBe("none-eligible");

    // Concurrent exhausted burst coalesces onto a single valid provision (bad row skipped & retried cleanly)
    const [p1, p2] = await Promise.all([
      provisioner.ensureCapacity({ reason: "exhausted" }),
      provisioner.ensureCapacity({ reason: "exhausted" }),
    ]);
    expect(p1).toMatchObject({ profile: "good1", email: "good1@example.com" });
    expect(p2).toEqual(p1);
    expect(spawns.map((s) => s.email)).toEqual(["bad@example.com", "good1@example.com"]);

    const updated = loadProfileRegistry(profilesFile);
    expect(Object.keys(updated.profiles).sort()).toEqual(["ato", "good1"]);
    expect(updated.profiles.good1?.env).toMatchObject({
      M365_SCENARIO: "OfficeWebIncludedCopilot",
      M365_LICENSE_TYPE: "Starter",
      M365_TRANSPORT: "streamhub",
    });

    // Now auto-placement selects good1 without needing warmup (80 > 10)
    const next = await placement.placeNewThread({
      profiles: Object.entries(updated.profiles).map(([name, c]) => ({ profile: name, port: c.port })),
      model: "gpt-6.3-astra",
    });
    expect(next).toMatchObject({ kind: "selected", profile: "good1", needsWarmup: false });

    // Dropping good1 below lowWatermark (<= 10) signals proactive warmup without blocking placement
    fakeNow += 1_000;
    readinessByPort.get(p1!.port)!.body.budget = { remaining: 5, capacity: 100, reserve: 20 };
    const low = await placement.placeNewThread({
      profiles: Object.entries(updated.profiles).map(([name, c]) => ({ profile: name, port: c.port })),
      model: "gpt-6.3-astra",
    });
    expect(low).toMatchObject({ kind: "selected", profile: "good1", needsWarmup: true });
    if (low.kind === "selected") low.lease.release();
    if (next.kind === "selected") next.lease.release();

    // Once ato finishes recharging, both ato and good1 stay alive and balance evenly
    fakeNow += 1_000;
    readinessByPort.get(4142)!.body.recharge = { account: "a".repeat(64), waitMs: 0 };
    readinessByPort.get(4142)!.body.budget = { remaining: 50, capacity: 100, reserve: 20 };
    const picked: string[] = [];
    for (let i = 0; i < 4; i++) {
      fakeNow += 1_000;
      const sel = await placement.placeNewThread({
        profiles: Object.entries(updated.profiles).map(([name, c]) => ({ profile: name, port: c.port })),
        model: "gpt-6.3-astra",
      });
      expect(sel.kind).toBe("selected");
      if (sel.kind === "selected") {
        picked.push(sel.profile);
        expect(sel.needsWarmup).toBe(false);
        sel.lease.release();
      }
    }
    expect(new Set(picked)).toEqual(new Set(["ato", "good1"]));
  });

  it.each([false, true])("inherits the shared native agent and policy from the selected template (explicit=%s)", async explicit => {
    dir = await mkdtemp(join(tmpdir(), "m365-pool-template-"));
    vi.stubEnv("HOME", dir);
    const profilesFile = join(dir, "profiles.json");
    const csvPath = join(dir, "users.csv");
    const policy = {
      allowCredits: false,
      routes: { "claude-opus-4.8": { transport: "streamhub", scenario: "included", agent: "native" } },
      rules: [{ allow: { model: "claude-opus-4.8", transport: "streamhub", scenario: "included", agent: "native" } }],
    };
    await writeFile(profilesFile, JSON.stringify({
      defaultProfile: explicit ? "other" : "template",
      profiles: {
        other: { port: 4141, dataDir: join(dir, "other") },
        template: { port: 4142, dataDir: join(dir, "template"), modelPolicy: policy, observe: { accessLog: true }, env: {
          M365_NATIVE_MCP_AGENT_ID: "T_shared.sentinelMcpAgent", M365_FRAMING_VARIANT: "relay_batch",
          M365_PASSWORD: "must-not-copy", M365_EMAIL: "template@example.com",
          M365_SECRETS_FILE: "/private/template/secrets.json", M365_BUDGET_LOGS: "/private/template/debug.log",
        } },
      },
    }));
    await writeFile(csvPath, "userPrincipalName\nnewuser@example.com\n");
    const readiness = new ManagedWorkerReadinessClient({ fetcher: async () => Response.json({
      profile: "newuser", authReady: true, capabilities: { backends: ["chat"], models: ["claude-opus-4.8"] },
    }) });
    const provisioner = new ManagedUserPoolProvisioner({
      readiness,
      env: () => ({ M365_PROFILES_FILE: profilesFile, M365_USER_POOL_CSV: csvPath,
        M365_USER_POOL_STATE_FILE: join(dir, "state.json"),
        ...(explicit ? { M365_USER_POOL_PROFILE_TEMPLATE: "template" } : {}),
      }),
      spawnWorker: async ({ profile, env }) => {
        expect(profile.modelPolicy).toEqual(policy);
        expect(env.M365_NATIVE_MCP_AGENT_ID).toBe("T_shared.sentinelMcpAgent");
        expect(JSON.parse(env.M365_MODEL_POLICY)).toEqual(policy);
        expect(env.M365_ACCESS_LOG).toBe("1");
        expect(env.M365_PASSWORD).toBe("");
        expect(env.M365_EMAIL).toBe("");
        expect(env.M365_BUDGET_LOGS).toBe("");
        expect(env.M365_SECRETS_FILE).not.toBe("/private/template/secrets.json");
        return { pid: 9992, exited: new Promise(() => {}), stop: async () => {} };
      },
    });
    const worker = await provisioner.ensureCapacity({ reason: "exhausted" });
    expect(worker?.profile).toBe("newuser");
    const created = loadProfileRegistry(profilesFile).profiles.newuser;
    expect(created.modelPolicy).toEqual(policy);
    expect(created.observe).toEqual({ accessLog: true });
    expect(created.env).toEqual({ M365_NATIVE_MCP_AGENT_ID: "T_shared.sentinelMcpAgent", M365_FRAMING_VARIANT: "relay_batch" });
  });

  it("rejects a missing explicitly selected template before consuming a CSV account", async () => {
    dir = await mkdtemp(join(tmpdir(), "m365-pool-invalid-template-"));
    vi.stubEnv("HOME", dir);
    const profilesFile = join(dir, "profiles.json");
    const stateFile = join(dir, "state.json");
    await writeFile(profilesFile, JSON.stringify({ profiles: {} }));
    const provisioner = new ManagedUserPoolProvisioner({
      readiness: new ManagedWorkerReadinessClient(),
      env: () => ({ M365_PROFILES_FILE: profilesFile, M365_USER_POOL_CSV: join(dir, "missing.csv"),
        M365_USER_POOL_PROFILE_TEMPLATE: "missing", M365_USER_POOL_STATE_FILE: stateFile }),
    });
    await expect(provisioner.ensureCapacity({ reason: "exhausted" })).rejects.toThrow('template profile "missing"');
    await expect(readFile(stateFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(loadProfileRegistry(profilesFile).profiles).toEqual({});
  });

  it('defaults sharedPassword to "defaultPass1" when M365_USER_POOL_PASSWORD is unset', () => {
    expect(loadUserPoolConfig({ M365_USER_POOL_CSV: "/tmp/users.csv" }).sharedPassword).toBe("defaultPass1");
    expect(loadUserPoolConfig({ M365_USER_POOL_CSV: "/tmp/users.csv", M365_USER_POOL_PASSWORD: "custom" }).sharedPassword).toBe("custom");
  });
});
