import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
  "M365_PI_PROXY_KEY",
  "M365_PI_PROXY_KEY_FILE",
  "PI_LAUNCH_REPORT",
  "M365_PROFILES_FILE",
  "M365_PI_AGENT_DIR",
async function runProcess(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<void> {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk; });
  const [code, signal] = await once(child, "close");
  if (code !== 0) throw new Error(`${command} exited with ${code ?? signal}: ${output}`);
}


describe("managed profile launcher", () => {
  it("syncs Pi models from the authenticated public managed gateway", async () => {
    const directory = tempDir();
    const gatewayPort = await freePort();
    const workerPort = await freePort();
    const apiKey = "fixture-public-gateway-key";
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
      if (request.headers.authorization !== `Bearer ${apiKey}`) {
        response.writeHead(401).end();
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
          M365_PROXY_KEY: "wrong-operator-key",
          M365_PI_PROXY_KEY: apiKey,
          M365_PROFILES_FILE: profilesFile,
          M365_PI_AGENT_DIR: agentDir,
        },
      });

      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      const provider = config.providers.m365;
      expect(provider).toMatchObject({
        api: "openai-completions",
        apiKey: "$M365_PROXY_KEY",
        baseUrl: `http://localhost:${gatewayPort}/v1`,
      });
      expect(provider.models.map((model: { id: string }) => model.id)).toEqual([
        "gpt-5.5",
        "h2564/gpt-5.5",
        "h2564/claude-sonnet-4.6",
      ]);
      expect(config.providers.unrelated.baseUrl).toBe("http://example.test/v1");
      expect(Object.keys(config.providers).sort()).toEqual(["m365", "unrelated"]);
      expect(gatewayRequests).toEqual([`GET /v1/models Bearer ${apiKey}`]);
      expect(workerModelRequests).toBe(0);
      expect(readFileSync(join(agentDir, "models.json"), "utf8")).not.toContain(apiKey);
      expect(readFileSync(join(agentDir, "extensions", "copilot-thread-id.ts"), "utf8"))
        .toContain("m365-copilot-proxy-managed: copilot-thread-id");
    } finally {
      gateway.close();
      worker.close();
    }
  });

  it("launches managed Pi on the gateway with discovered namespaced models", async () => {
    const directory = tempDir();
    const [gatewayPort, workerPort] = await Promise.all([freePort(), freePort()]);
    const apiKey = "fixture-pi-launch-key";
    const gatewayRequests: string[] = [];
    const gateway = createHttpServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200).end("ok");
        return;
      }
      gatewayRequests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
      if (request.url !== "/v1/models" || request.headers.authorization !== `Bearer ${apiKey}`) {
        response.writeHead(401).end();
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
    writeFileSync(fakePi, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PI_LAUNCH_REPORT, JSON.stringify({ args: process.argv.slice(2), key: process.env.M365_PROXY_KEY }));\n`);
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
          M365_PROXY_KEY: apiKey,
          M365_PI_PROXY_KEY: apiKey,
          M365_PROFILES_FILE: profilesFile,
        },
      });

      const launch = JSON.parse(readFileSync(launchReport, "utf8"));
      expect(launch).toEqual({
        args: ["--provider", "m365", "--model", "h2564/gpt-5.5", "--fixture-arg"],
        key: apiKey,
      });
      expect(gatewayRequests).toEqual([`GET /v1/models Bearer ${apiKey}`]);
      const agentDir = join(piHome, ".pi", "agent");
      const config = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
      expect(config.providers.m365.baseUrl).toBe(`http://localhost:${gatewayPort}/v1`);
      expect(config.providers.m365.models.map((model: { id: string }) => model.id)).toEqual([
        "gpt-5.5",
        "h2564/gpt-5.5",
      ]);
      expect(readFileSync(join(agentDir, "models.json"), "utf8")).not.toContain(apiKey);
      expect(readFileSync(join(agentDir, "settings.json"), "utf8")).not.toContain(apiKey);
      expect(readFileSync(join(agentDir, "extensions", "copilot-thread-id.ts"), "utf8"))
        .toContain("m365-copilot-proxy-managed: copilot-thread-id");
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
    writeFileSync(fakePi, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PI_LAUNCH_REPORT, JSON.stringify({ args: process.argv.slice(2), key: process.env.M365_PROXY_KEY ?? null }));\n`);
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
          M365_PROXY_KEY: "",
          MODEL: "",
          PORT: String(port),
        },
      });

      const launch = JSON.parse(readFileSync(launchReport, "utf8"));
      expect(launch).toEqual({
        args: ["--provider", "m365", "--model", "m365-copilot", "--legacy-flag"],
        key: "",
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