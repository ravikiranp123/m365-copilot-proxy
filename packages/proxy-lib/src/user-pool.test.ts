import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CsvUserPoolStore,
  allocateWorkerPort,
  deriveProfileName,
  scanExistingProfileEmails,
  writeProfileSecretsFile,
} from "./user-pool.js";
import { buildManagedGatewayEnv, buildManagedWorkerEnv, managedBaseEnvFrom } from "./worker-env.js";

describe("CsvUserPoolStore", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  it("streams rows sequentially with O(1) cursor persistence across reloads and skips existing/invalid rows", async () => {
    dir = await mkdtemp(join(tmpdir(), "m365-csv-pool-"));
    const csv = join(dir, "users.csv");
    const statePath = join(dir, "state.json");
    await writeFile(csv, [
      "email,mfa_secret,scenario",
      "existing@example.com,,",
      "bad-line-without-at,,",
      "alice@example.com,JBSWY3DPEHPK3PXP,OfficeWebPaidCopilot",
      '"bob@example.com",,',
      "",
      "carol@example.com,,",
    ].join("\n"));

    const store1 = new CsvUserPoolStore(csv, statePath);
    const skip = new Set(["existing@example.com"]);
    const first = store1.pullNext({ sharedPassword: "shared-password", skipEmails: skip });
    expect(first).toEqual({
      email: "alice@example.com",
      password: "shared-password",
      mfaSecret: "JBSWY3DPEHPK3PXP",
      scenario: "OfficeWebPaidCopilot",
    });
    store1.markProvisioned("alice@example.com", "alice");

    // Reopen store from persisted byteOffset state
    const store2 = new CsvUserPoolStore(csv, statePath);
    const second = store2.pullNext({ sharedPassword: "shared-password", skipEmails: skip });
    expect(second).toEqual({
      email: "bob@example.com",
      password: "shared-password",
    });
    store2.markFailed("bob@example.com", "invalid credentials");

    const third = store2.pullNext({ sharedPassword: "shared-password", skipEmails: skip });
    expect(third).toEqual({ email: "carol@example.com", password: "shared-password" });
    expect(store2.pullNext({ sharedPassword: "shared-password", skipEmails: skip })).toBeNull();
    expect(store2.summary()).toMatchObject({ provisionedCount: 1, failedCount: 1 });
  });

  it("reads Entra userPrincipalName exports and skips Guest/#EXT# rows", async () => {
    dir = await mkdtemp(join(tmpdir(), "m365-entra-csv-"));
    const csv = join(dir, "entra.csv");
    await writeFile(csv, [
      "id,displayName,userPrincipalName,identityVerificationState,identityVerificationExpiryDateTime,userType,onPremisesSyncEnabled,identities,companyName,creationType,isHardDeleteProtectionEnabled",
      '1,Guest,guest_gmail.com#EXT#@secadvbot.onmicrosoft.com,,,Guest,,"[{""signInType"":""userPrincipalName""}]",,,',
      '2,Test User1,testuser1@secadvbot.onmicrosoft.com,,,Member,,"[{""signInType"":""userPrincipalName"",""issuerAssignedId"":""testuser1@secadvbot.onmicrosoft.com""}]",,,',
    ].join("\r\n"));

    const store = new CsvUserPoolStore(csv, join(dir, "state.json"));
    expect(store.pullNext({ sharedPassword: "defaultPass1" })).toEqual({
      email: "testuser1@secadvbot.onmicrosoft.com",
      password: "defaultPass1",
    });
    expect(store.pullNext({ sharedPassword: "defaultPass1" })).toBeNull();
  });
});

describe("profile allocation and secrets isolation", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  it("derives valid unique profile names and allocates unused ports", async () => {
    expect(deriveProfileName("default@example.com", undefined, [])).toBe("pool-default");
    expect(deriveProfileName("Alice+1@example.com", undefined, ["Alice-1"])).toMatch(/^Alice-1-[a-f0-9]{6}$/);

    const port = await allocateWorkerPort(
      { routing: { mode: "auto", port: 4141 }, profiles: { a: { port: 4142 }, b: { port: 4145 } } },
      async (p) => p !== 4146,
    );
    expect(port).toBe(4147);
  });

  it("writes 0600 secrets files and isolates M365_USER_POOL_PASSWORD to gateway only", async () => {
    dir = await mkdtemp(join(tmpdir(), "m365-csv-secrets-"));
    const profileDir = join(dir, "alice");
    const secretsFile = join(profileDir, "secrets.json");
    writeProfileSecretsFile(secretsFile, { email: "alice@example.com", password: "pw", mfaSecret: "TOTP" });
    expect((await stat(secretsFile)).mode & 0o777).toBe(0o600);

    const emails = scanExistingProfileEmails(
      { profiles: { alice: { port: 4142, dataDir: profileDir } } },
      (_n, p) => p.dataDir!,
    );
    expect(emails).toEqual(new Set(["alice@example.com"]));

    const rawEnv = { M365_USER_POOL_PASSWORD: "pool-secret", M365_AVOID_THROTTLING: "1", OPENAI_API_KEY: "secret" };
    const gwBase = managedBaseEnvFrom({}, rawEnv, true);
    const gwEnv = buildManagedGatewayEnv(join(dir, "profiles.json"), 4141, "auto", dir, gwBase);
    const workerBase = managedBaseEnvFrom({}, rawEnv, false);
    const workerEnv = buildManagedWorkerEnv("alice", { port: 4142, dataDir: profileDir }, join(dir, "profiles.json"), workerBase);

    expect(gwEnv.M365_USER_POOL_PASSWORD).toBe("pool-secret");
    expect(gwEnv.OPENAI_API_KEY).toBeUndefined();
    expect(workerEnv.M365_USER_POOL_PASSWORD).toBeUndefined();
  });
});
