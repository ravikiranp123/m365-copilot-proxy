import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildManagedProcessSpecs,
  startProcessSpecs,
  stopPid,
  validateManagedTopology,
} from "./profiles.js";
import { loadProfileRegistry, type ProfileRegistry } from "../packages/proxy-lib/src/profiles.js";
import { loadManagedRuntime } from "../packages/proxy/lib/managed-runtime.js";

// These fixture processes must use real OS timers: readiness is observed across
// child-process startup and TCP binding, outside Vitest's fake-timer clock.
const FIXTURE = `
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
if (process.env.M365_FIXTURE_EXIT === "1") {
  setTimeout(() => process.exit(17), 25);
} else {
  const report = {
    role: process.env.M365_ROLE,
    profile: process.env.M365_PROFILE || null,
    agentId: process.env.M365_AGENT_ID || null,
    secretsFile: process.env.M365_SECRETS_FILE || null,
    oauthTokenPresent: !!process.env.M365_OAUTH_TOKEN,
    passwordPresent: !!process.env.M365_PASSWORD,
    customCredentialPresent: !!process.env.M365_CUSTOM_CREDENTIAL,
    port: process.env.PORT,
    backends: process.env.M365_BACKENDS,
    transport: process.env.M365_TRANSPORT || null,
    host: process.env.NITRO_HOST || process.env.HOST || null,
    hostVariable: process.env.HOST || null,
    nitroHostVariable: process.env.NITRO_HOST || null,
    workerTokenPresent: !!process.env.M365_WORKER_TOKEN,
    privateCredentialPresent: !!(
      process.env.M365_PASSWORD ||
      process.env.M365_OAUTH_TOKEN ||
      process.env.OPENAI_API_KEY ||
      process.env.NPM_TOKEN
    ),
    avoidThrottling: process.env.M365_AVOID_THROTTLING,
    routingMode: process.env.M365_ROUTING_MODE || null,
  };
  if (process.env.M365_FIXTURE_REPORT_FILE) writeFileSync(process.env.M365_FIXTURE_REPORT_FILE, JSON.stringify(report));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  });
  const listen = () => server.listen(Number(process.env.PORT), "127.0.0.1");
  if (process.env.M365_FIXTURE_DELAY_MS) setTimeout(listen, Number(process.env.M365_FIXTURE_DELAY_MS));
  else listen();
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}
`;

const TEST_CREDENTIAL_ENV = [
  "M365_AVOID_THROTTLING",
  "PI_LAUNCH_REPORT",
  "M365_AGENT_ID",
  "M365_SECRETS_FILE",
  "M365_PASSWORD",
  "M365_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "NPM_TOKEN",
  "M365_CUSTOM_CREDENTIAL",
  "M365_ROUTING_MODE",
  "M365_PROFILES_FILE",
  "M365_PI_AGENT_DIR",
] as const;
const previousCredentialEnv = Object.fromEntries(
  TEST_CREDENTIAL_ENV.map((key) => [key, process.env[key]]),
);
const previousFixtureReport = process.env.M365_FIXTURE_REPORT_FILE;
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m365-profiles-launcher-"));
  tempDirs.push(dir);
  return dir;
}

async function runProcess(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<void> {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk; });
  const [code, signal] = await once(child, "close");
  if (code !== 0) throw new Error(`${command} exited with ${code ?? signal}: ${output}`);
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port");
  const { port } = address;
  const closed = once(server, "close");
  server.close();
  await closed;
  return port;
}

async function waitForHealth(port: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // The fixture child may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fixture on ${port} did not become healthy`);
}

async function registryFixture(): Promise<{ registry: ProfileRegistry; path: string; directory: string }> {
  const directory = tempDir();
  const [gatewayPort, includedPort, premiumPort, brokenPort] = await Promise.all([
    freePort(), freePort(), freePort(), freePort(),
  ]);
  const profilesPath = join(directory, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({
    routing: { port: gatewayPort },
    profiles: {
      included: {
        port: includedPort,
        dataDir: join(directory, "accounts", "included"),
        models: ["gpt-5.5"],
        env: { M365_FIXTURE_REPORT_FILE: join(directory, "included.json") },
      },
      premium: {
        port: premiumPort,
        dataDir: join(directory, "accounts", "premium"),
        models: ["gpt-5.5", "gpt-6.1-sol"],
        env: {
          M365_FIXTURE_REPORT_FILE: join(directory, "premium.json"),
          M365_OAUTH_TOKEN: "profile-oauth-token",
          M365_PASSWORD: "profile-password",
          M365_CUSTOM_CREDENTIAL: "profile-custom-credential",
          M365_AGENT_ID: "premium-profile-agent",
        },
      },
      broken: {
        port: brokenPort,
        dataDir: join(directory, "accounts", "broken"),
        models: ["gpt-5.5"],
        env: { M365_FIXTURE_EXIT: "1" },
      },
    },
  }));
  return { registry: loadProfileRegistry(profilesPath), path: profilesPath, directory };
}

afterEach(() => {
  for (const key of TEST_CREDENTIAL_ENV) {
    const value = previousCredentialEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (previousFixtureReport === undefined) delete process.env.M365_FIXTURE_REPORT_FILE;
  else process.env.M365_FIXTURE_REPORT_FILE = previousFixtureReport;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("managed profile launcher", () => {
  it("syncs Pi models from the local managed gateway without credentials or installing extensions", async () => {
    const directory = tempDir();
    const gatewayPort = await freePort();
    const workerPort = await freePort();
    const gatewayRequests: string[] = [];
    let workerModelRequests = 0;
    const models = [
      { id: "gpt-5.5" },
      { id: "h2564/gpt-5.5" },
      { id: "h2564/claude-sonnet-4.6" },
      { id: "other/gpt-6.1-sol" },
      { id: "unknown-model" },
    ];
    const gateway = createHttpServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200).end("ok");
        return;
      }
      gatewayRequests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
      if (request.url !== "/v1/models") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models }));
    });
    const worker = createHttpServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200).end("ok");
        return;
      }
      if (request.url === "/v1/models") workerModelRequests++;
      response.writeHead(401).end();
    });
    gateway.listen(gatewayPort, "127.0.0.1");
    worker.listen(workerPort, "127.0.0.1");
    await Promise.all([once(gateway, "listening"), once(worker, "listening")]);

    const profilesFile = join(directory, "profiles.json");
    const agentDir = join(directory, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { unrelated: { baseUrl: "http://example.test/v1" } } }));
    mkdirSync(join(agentDir, "extensions"));
    writeFileSync(join(agentDir, "extensions", "user-owned.ts"), "// preserve user extension\n");
    writeFileSync(profilesFile, JSON.stringify({
      defaultProfile: "h2564",
      routing: { mode: "auto", port: gatewayPort },
      profiles: {
        h2564: {
          port: workerPort,
          dataDir: join(directory, "account"),
          models: ["gpt-5.5", "claude-sonnet-4.6"],
        },
      },
    }));

    try {
      await runProcess(process.execPath, ["--import", "tsx", "scripts/profiles.ts", "sync"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          M365_AVOID_THROTTLING: "1",
          M365_PROFILES_FILE: profilesFile,
          M365_PI_AGENT_DIR: agentDir,
        },
      });

      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      const provider = config.providers.m365;
      expect(provider).toMatchObject({
        api: "openai-completions",
        apiKey: "not-needed",
        baseUrl: `http://localhost:${gatewayPort}/v1`,
      });
      expect(provider.models.map((model: { id: string }) => model.id)).toEqual([
        "gpt-5.5",
        "unknown-model",
      ]);
      expect(config.providers.unrelated.baseUrl).toBe("http://example.test/v1");
      expect(Object.keys(config.providers).sort()).toEqual(["m365", "unrelated"]);
      expect(gatewayRequests).toEqual(["GET /v1/models "]);
      expect(workerModelRequests).toBe(0);
      expect(readFileSync(join(agentDir, "extensions", "user-owned.ts"), "utf8")).toBe("// preserve user extension\n");
      expect(existsSync(join(agentDir, "extensions", "copilot-thread-id.ts"))).toBe(false);
    } finally {
      gateway.close();
      worker.close();
    }
  });

  it("syncs namespaced gateway models in fixed mode", async () => {
    const directory = tempDir();
    const gatewayPort = await freePort();
    const workerPort = await freePort();
    const gateway = createHttpServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200).end("ok");
        return;
      }
      if (request.url !== "/v1/models") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
        { id: "h2564/gpt-5.5" },
        { id: "h2564/claude-sonnet-4.6" },
        { id: "other/gpt-6.1-sol" },
      ] }));
    });
    gateway.listen(gatewayPort, "127.0.0.1");
    await once(gateway, "listening");

    const profilesFile = join(directory, "profiles.json");
    const agentDir = join(directory, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), "{}");
    writeFileSync(profilesFile, JSON.stringify({
      defaultProfile: "h2564",
      routing: { mode: "fixed", port: gatewayPort },
      profiles: {
        h2564: { port: workerPort, dataDir: join(directory, "account"), models: ["gpt-5.5", "claude-sonnet-4.6"] },
      },
    }));

    try {
      await runProcess(process.execPath, ["--import", "tsx", "scripts/profiles.ts", "sync"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          M365_AVOID_THROTTLING: "1",
          M365_PROFILES_FILE: profilesFile,
          M365_PI_AGENT_DIR: agentDir,
        },
      });

      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      // Fixed mode keeps the namespaced per-profile IDs and drops the
      // unknown-profile `other/...`; it has no bare IDs to keep.
      expect(config.providers.m365.models.map((model: { id: string }) => model.id)).toEqual([
        "h2564/gpt-5.5",
        "h2564/claude-sonnet-4.6",
      ]);
    } finally {
      gateway.close();
    }
  });

  it("launches managed Pi on the gateway with bare auto-mode models and no credential", async () => {
    const directory = tempDir();
    const [gatewayPort, workerPort] = await Promise.all([freePort(), freePort()]);
    const gatewayRequests: string[] = [];
    const gateway = createHttpServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200).end("ok");
        return;
      }
      gatewayRequests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
      if (request.url !== "/v1/models") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
        { id: "gpt-5.5" },
        { id: "h2564/gpt-5.5" },
      ] }));
    });
    gateway.listen(gatewayPort, "127.0.0.1");
    await once(gateway, "listening");

    const profilesFile = join(directory, "profiles.json");
    const piHome = join(directory, "pi-home");
    const binDir = join(directory, "bin");
    const launchReport = join(directory, "pi-launch.json");
    mkdirSync(binDir, { recursive: true });
    const fakePi = join(binDir, "pi");
    writeFileSync(fakePi, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PI_LAUNCH_REPORT, JSON.stringify({ args: process.argv.slice(2) }));\n`);
    chmodSync(fakePi, 0o755);
    mkdirSync(join(piHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(piHome, ".pi", "agent", "models.json"), "{}");
    writeFileSync(profilesFile, JSON.stringify({
      defaultProfile: "h2564",
      routing: { mode: "auto", port: gatewayPort },
      profiles: { h2564: { port: workerPort, dataDir: join(directory, "account"), models: ["gpt-5.5"] } },
    }));

    try {
      await runProcess("bash", ["scripts/pi-local.sh", "--fixture-arg"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: directory,
          PIHOME: piHome,
          PI_CODING_AGENT_DIR: join(piHome, ".pi", "agent"),
          PI_LAUNCH_REPORT: launchReport,
          M365_AVOID_THROTTLING: "1",
          PORT: String(workerPort),
          M365_PROFILES_FILE: profilesFile,
        },
      });

      const launch = JSON.parse(readFileSync(launchReport, "utf8"));
      expect(launch).toEqual({
        args: ["--provider", "m365", "--model", "gpt-5.5", "--fixture-arg"],
      });
      expect(gatewayRequests).toEqual(["GET /v1/models "]);
      const agentDir = join(piHome, ".pi", "agent");
      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      expect(config.providers.m365.baseUrl).toBe(`http://localhost:${gatewayPort}/v1`);
      expect(config.providers.m365.models.map((model: { id: string }) => model.id)).toEqual([
        "gpt-5.5",
      ]);
      expect(existsSync(join(agentDir, "extensions", "copilot-thread-id.ts"))).toBe(false);
    } finally {
      gateway.close();
    }
  });

  it("keeps legacy Pi setup on its local proxy and static model IDs", async () => {
    const directory = tempDir();
    const port = await freePort();
    const piHome = join(directory, "pi-home");
    const binDir = join(directory, "bin");
    const launchReport = join(directory, "pi-launch.json");
    const legacyServer = createHttpServer((_request, response) => response.writeHead(200).end("ok"));
    legacyServer.listen(port, "127.0.0.1");
    await once(legacyServer, "listening");
    mkdirSync(binDir, { recursive: true });
    const fakePi = join(binDir, "pi");
    writeFileSync(fakePi, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PI_LAUNCH_REPORT, JSON.stringify({ args: process.argv.slice(2) }));\n`);
    chmodSync(fakePi, 0o755);

    try {
      await runProcess("bash", ["scripts/pi-local.sh", "--legacy-flag"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: directory,
          PIHOME: piHome,
          PI_LAUNCH_REPORT: launchReport,
          M365_PROFILES_FILE: join(directory, "missing-profiles.json"),
          MODEL: "",
          PORT: String(port),
        },
      });

      const launch = JSON.parse(readFileSync(launchReport, "utf8"));
      expect(launch).toEqual({
        args: ["--provider", "m365", "--model", "m365-copilot", "--legacy-flag"],
      });
      const agentDir = join(piHome, ".pi", "agent");
      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      expect(config.providers.m365.baseUrl).toBe(`http://localhost:${port}/v1`);
      expect(config.providers.m365.apiKey).toBe("not-needed");
      expect(config.providers.m365.models.map((model: { id: string }) => model.id)).toContain("gpt-5.4");
    } finally {
      legacyServer.close();
    }
  });

  it("preflights worker groups, ports, and account data topology", async () => {
    const { registry, path } = await registryFixture();
    expect(() => validateManagedTopology(registry)).not.toThrow();


    const overlappingDirs = {
      ...registry,
      profiles: {
        ...registry.profiles,
        premium: { ...registry.profiles.premium, dataDir: registry.profiles.included.dataDir },
      },
    };
    expect(() => validateManagedTopology(overlappingDirs)).toThrow(/overlap/i);

    const gatewayCollision = {
      ...registry,
      routing: { ...registry.routing!, port: registry.profiles.included.port },
    };
    expect(() => validateManagedTopology(gatewayCollision)).toThrow(/port/i);

  });

  it("rejects reserved and malformed worker names and malformed or repeated model IDs", async () => {
    const { registry, directory } = await registryFixture();
    const gatewayDir = join(directory, "gateway-state");
    for (const name of ["gateway", "all", "bad/name", " bad"]) {
      const profiles = { ...registry.profiles, [name]: registry.profiles.included };
      expect(() => validateManagedTopology({ ...registry, profiles }, gatewayDir)).toThrow(/invalid or reserved profile name/);
    }
  });

  it("rejects worker port collisions with other workers and the gateway", async () => {
    const { registry, directory } = await registryFixture();
    const gatewayDir = join(directory, "gateway-state");
    const profiles = { ...registry.profiles, premium: { ...registry.profiles.premium, port: registry.profiles.included.port } };
    expect(() => validateManagedTopology({ ...registry, profiles }, gatewayDir)).toThrow(/share port/);
    const routing = { ...registry.routing!, port: registry.profiles.included.port };
    expect(() => validateManagedTopology({ ...registry, routing }, gatewayDir)).toThrow(/share port/);
  });

  it("rejects nested worker and gateway state directories, including symlink aliases", async () => {
    const { registry, directory } = await registryFixture();
    const gatewayDir = join(directory, "gateway-state");
    const nestedWorker = { ...registry.profiles.premium, dataDir: join(registry.profiles.included.dataDir!, "nested") };
    expect(() => validateManagedTopology({ ...registry, profiles: { ...registry.profiles, premium: nestedWorker } }, gatewayDir)).toThrow(/overlap/);
    expect(() => validateManagedTopology(registry, join(registry.profiles.included.dataDir!, "gateway"))).toThrow(/overlap/);
    expect(() => validateManagedTopology({ ...registry, profiles: { ...registry.profiles, included: { ...registry.profiles.included, dataDir: join(gatewayDir, "worker") } } }, gatewayDir)).toThrow(/overlap/);

    mkdirSync(registry.profiles.included.dataDir!, { recursive: true });
    const alias = join(directory, "included-alias");
    try {
      symlinkSync(registry.profiles.included.dataDir!, alias, "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    expect(() => validateManagedTopology({ ...registry, profiles: { ...registry.profiles, premium: { ...registry.profiles.premium, dataDir: join(alias, "child") } } }, gatewayDir)).toThrow(/overlap/);
    expect(() => validateManagedTopology(registry, join(alias, "gateway"))).toThrow(/overlap/);
  });

  it("selects only named workers, resolves the default alias and rejects invalid selections without creating tokens", async () => {
    const { registry, path, directory } = await registryFixture();
    const gatewayDir = join(directory, "gateway-state");
    const configured = { ...registry, defaultProfile: "premium" };
    const specs = buildManagedProcessSpecs(configured, path, ["default"], false, gatewayDir);
    expect(specs.map((spec) => spec.name)).toEqual(["premium"]);
    expect(existsSync(join(registry.profiles.premium.dataDir!, ".worker-token"))).toBe(false);
    expect(existsSync(join(registry.profiles.included.dataDir!, ".worker-token"))).toBe(false);
    expect(existsSync(gatewayDir)).toBe(false);

    expect(() => buildManagedProcessSpecs(configured, path, ["default", "premium"], true, gatewayDir)).toThrow(/duplicate profiles/);
    expect(() => buildManagedProcessSpecs(configured, path, ["included", "missing"], true, gatewayDir)).toThrow(/unknown profile/);
    const invalid = { ...configured, profiles: { ...configured.profiles, included: { ...configured.profiles.included, models: ["not a model"] } } };
    expect(existsSync(join(registry.profiles.included.dataDir!, ".worker-token"))).toBe(false);
    expect(existsSync(join(registry.profiles.broken.dataDir!, ".worker-token"))).toBe(false);
    expect(existsSync(gatewayDir)).toBe(false);
  });

  it("keeps healthy workers running when a peer exits before readiness", async () => {
    const { registry, path, directory } = await registryFixture();
    const specs = buildManagedProcessSpecs(registry, path, ["included", "broken"], false, join(directory, "gateway-state"));
    const fixtureEntry = join(directory, "fixture.mjs");
    writeFileSync(fixtureEntry, FIXTURE);
    const healthy = specs.find((spec) => spec.name === "included")!;
    const broken = specs.find((spec) => spec.name === "broken")!;
    try {
      const result = await startProcessSpecs(specs, { entry: fixtureEntry, foreground: true, readinessTimeoutMs: 1_000, readinessIntervalMs: 10 });
      expect(result.started.map((entry) => entry.name)).toEqual(["included"]);
      expect(result.failures).toEqual([expect.stringMatching(/broken.*exited before becoming healthy.*17/)]);
      expect(existsSync(broken.pidPath)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${healthy.port}/health`)).resolves.toMatchObject({ status: 200 });
    } finally {
      if (existsSync(healthy.pidPath)) await stopPid(Number(readFileSync(healthy.pidPath, "utf8")), healthy.pidPath, 1_000);
    }
  });

  it("terminates a child and removes its pid file after readiness times out", async () => {
    const { registry, path, directory } = await registryFixture();
    const [spec] = buildManagedProcessSpecs(registry, path, ["included"], false, join(directory, "gateway-state"));
    const fixtureEntry = join(directory, "fixture.mjs");
    writeFileSync(fixtureEntry, FIXTURE);
    const delayed = { ...spec, env: { ...spec.env, M365_FIXTURE_DELAY_MS: "1000" } };
    try {
      const result = await startProcessSpecs([delayed], { entry: fixtureEntry, foreground: true, readinessTimeoutMs: 250, readinessIntervalMs: 10 });
      expect(result.started).toEqual([]);
      expect(result.failures).toEqual([expect.stringMatching(/included.*did not become healthy within 250ms/)]);
      expect(existsSync(spec.pidPath)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${spec.port}/health`)).rejects.toThrow();
    } finally {
      if (existsSync(spec.pidPath)) await stopPid(Number(readFileSync(spec.pidPath, "utf8")), spec.pidPath, 1_000);
    }
  });

  it("runs start-all fixtures with loopback-only isolated worker environments", async () => {
    process.env.M365_AVOID_THROTTLING = "1";
    process.env.M365_AGENT_ID = "inherited-agent-id";
    process.env.M365_SECRETS_FILE = "/tmp/inherited-secrets.json";
    process.env.M365_PASSWORD = "inherited-password";
    process.env.M365_OAUTH_TOKEN = "inherited-oauth-token";
    process.env.OPENAI_API_KEY = "inherited-api-key";
    process.env.NPM_TOKEN = "inherited-package-token";
    process.env.M365_CUSTOM_CREDENTIAL = "inherited-custom-credential";
    const { registry, path, directory } = await registryFixture();
    delete process.env.M365_ROUTING_MODE;
    process.env.M365_FIXTURE_REPORT_FILE = join(directory, "gateway.json");
    const gatewayDir = join(directory, "gateway-state");
    const specs = buildManagedProcessSpecs(registry, path, Object.keys(registry.profiles), true, gatewayDir);
    const fixtureEntry = join(directory, "fixture.mjs");
    writeFileSync(fixtureEntry, FIXTURE);

    expect(specs.every((spec) => spec.env.HOST === "127.0.0.1" && spec.env.NITRO_HOST === "127.0.0.1")).toBe(true);
    expect(specs.every((spec) => !spec.env.M365_WORKER_TOKEN && !spec.env.M365_WORKER_TOKENS)).toBe(true);
    expect(Object.keys(registry.profiles).every((name) => !existsSync(join(registry.profiles[name]!.dataDir!, ".worker-token")))).toBe(true);
    expect(specs.find((spec) => spec.name === "gateway")!.env.M365_ROUTING_MODE).toBe("auto");
    expect(loadManagedRuntime(specs.find((spec) => spec.name === "gateway")!.env))
      .toMatchObject({ role: "gateway", registry: { routing: { mode: "auto" } } });
    process.env.M365_ROUTING_MODE = "fixed";
    const overriddenSpecs = buildManagedProcessSpecs(registry, path, Object.keys(registry.profiles), true, gatewayDir);
    expect(overriddenSpecs.find((spec) => spec.name === "gateway")!.env.M365_ROUTING_MODE).toBe("fixed");
    expect(overriddenSpecs.filter((spec) => spec.role === "worker").every((spec) => spec.env.M365_ROUTING_MODE === undefined)).toBe(true);
    expect(loadManagedRuntime(overriddenSpecs.find((spec) => spec.name === "gateway")!.env))
      .toMatchObject({ role: "gateway", registry: { routing: { mode: "fixed" } } });
    const workers = specs.filter((spec) => spec.role === "worker");
    for (const spec of workers) {
      expect(loadManagedRuntime(spec.env)).toMatchObject({ role: "worker", profile: spec.name });
    }
    const starting = startProcessSpecs(specs, {
      entry: fixtureEntry,
      foreground: true,
      readinessTimeoutMs: 2_000,
      readinessIntervalMs: 10,
    });
    const healthySpecs = specs.filter((spec) => spec.name !== "broken");
    await Promise.all(healthySpecs.map((spec) => waitForHealth(spec.port)));
    const reports = ["included", "premium", "gateway"].map((name) =>
      JSON.parse(readFileSync(join(directory, `${name}.json`), "utf8")),
    );
    expect(reports.find((report) => report.role === "gateway")).toMatchObject({
      role: "gateway",
      profile: null,
      agentId: null,
      secretsFile: null,
      backends: "chat",
      workerTokenPresent: false,
      privateCredentialPresent: false,
      oauthTokenPresent: false,
      passwordPresent: false,
      customCredentialPresent: false,
      avoidThrottling: "1",
      routingMode: "auto",
      hostVariable: "127.0.0.1",
      nitroHostVariable: "127.0.0.1",
    });
    expect(reports.filter((report) => report.role === "worker")).toEqual(expect.arrayContaining([
      expect.objectContaining({ profile: "included", agentId: null, secretsFile: join(registry.profiles.included.dataDir!, "secrets.json"), oauthTokenPresent: false, passwordPresent: false, customCredentialPresent: false, backends: "chat", transport: "streamhub", host: "127.0.0.1", workerTokenPresent: false, hostVariable: "127.0.0.1", nitroHostVariable: "127.0.0.1", privateCredentialPresent: false, avoidThrottling: "1" }),
      expect.objectContaining({ profile: "premium", agentId: "premium-profile-agent", secretsFile: join(registry.profiles.premium.dataDir!, "secrets.json"), oauthTokenPresent: false, passwordPresent: false, customCredentialPresent: false, backends: "chat", transport: "streamhub", host: "127.0.0.1", workerTokenPresent: false, hostVariable: "127.0.0.1", nitroHostVariable: "127.0.0.1", privateCredentialPresent: false, avoidThrottling: "1" }),
    ]));

    const included = specs.find((spec) => spec.name === "included")!;
    const premium = specs.find((spec) => spec.name === "premium")!;
    const gateway = specs.find((spec) => spec.name === "gateway")!;
    const includedPid = Number(readFileSync(included.pidPath, "utf8"));
    await stopPid(includedPid, included.pidPath, 1_000);
    await expect(fetch(`http://127.0.0.1:${included.port}/health`)).rejects.toThrow();
    await expect(fetch(`http://127.0.0.1:${premium.port}/health`)).resolves.toMatchObject({ status: 200 });
    await expect(fetch(`http://127.0.0.1:${gateway.port}/health`)).resolves.toMatchObject({ status: 200 });

    await Promise.all([premium, gateway].map((spec) => stopPid(Number(readFileSync(spec.pidPath, "utf8")), spec.pidPath, 1_000)));
    const result = await starting;
    expect(result.failures).toEqual([expect.stringMatching(/broken.*exited before becoming healthy/)]);
    expect(result.started.map((entry) => entry.name).sort()).toEqual(["gateway", "included", "premium"]);
    expect(existsSync(join(gatewayDir, "gateway.log"))).toBe(false);
  });

  it("isolates inherited M365_TRANSPORT while allowing per-profile chathub overrides", async () => {
    const prevTransport = process.env.M365_TRANSPORT;
    process.env.M365_TRANSPORT = "chathub";
    try {
      const { registry, path, directory } = await registryFixture();
      const chathubRegistry = {
        ...registry,
        profiles: {
          ...registry.profiles,
          premium: { ...registry.profiles.premium, env: { ...registry.profiles.premium.env, M365_TRANSPORT: "chathub" } },
        },
      };
      writeFileSync(path, JSON.stringify(chathubRegistry));
      const specs = buildManagedProcessSpecs(chathubRegistry, path, ["included", "premium"], false, join(directory, "gateway-state"));
      const included = specs.find((spec) => spec.name === "included")!;
      const premium = specs.find((spec) => spec.name === "premium")!;
      expect(included.env.M365_TRANSPORT).toBe("streamhub");
      expect(premium.env.M365_TRANSPORT).toBe("chathub");
      expect(loadManagedRuntime(included.env)).toMatchObject({ role: "worker", profile: "included" });
      expect(loadManagedRuntime(premium.env)).toMatchObject({ role: "worker", profile: "premium" });
    } finally {
      if (prevTransport === undefined) delete process.env.M365_TRANSPORT;
      else process.env.M365_TRANSPORT = prevTransport;
    }
  });
});
