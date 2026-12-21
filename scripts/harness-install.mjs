#!/usr/bin/env node
// Install flow for the Copilot Harness declarative agent.
//
//   pnpm harness:install <dev|prod> --origin <https url> [--agent-env <path>] [--name <display name>]
//
// It builds the ZIP (scripts/da-app/build-copilot-harness.mjs), prints the
// admin-center upload steps, then prompts for the full agent id Microsoft's
// registry assigns (T_<guid>.copilotHarnessAgent, read from the agent's detail
// page in Copilot), validates its shape, and writes M365_NATIVE_MCP_AGENT_ID to
// the env file named by --agent-env (default ~/.config/opencode-m365/harness/<env>.env).
// Not --env-file: Node 24 reads that flag anywhere in argv, even after the script
// path, and exits with "node: <path>: not found" before this script runs.
//
// After writing the agent id it grants the agent's tools "Always allow" (step 7b,
// scripts/harness-grant.mjs → core grantToolPermissions); a priming turn is not
// run. See docs/native-mcp.md.
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { defaultHarnessName } from "./da-app/copilot-harness.mjs";
import { runHarnessGrant } from "./harness-grant.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

/** The registry agent id shape: T_<guid>.copilotHarnessAgent. */
const AGENT_ID_RE = /^T_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.copilotHarnessAgent$/i;

export function isValidAgentId(value) {
  return AGENT_ID_RE.test(String(value ?? "").trim());
}

/** The admin-center upload steps, as a list of lines. */
export function uploadSteps(zipRel) {
  return [
    "Upload the package in the Microsoft 365 admin center:",
    "  1. Open https://admin.microsoft.com (older layouts: Settings → Integrated apps → Upload custom apps)",
    "  2. Agents → All agents → Registry → Add agent",
    `  3. Choose file: ${zipRel}`,
    "  4. Publish, then Deploy to \"Just me\"",
    "  5. Open the deployed agent in Copilot and copy its full id (T_<guid>.copilotHarnessAgent)",
  ];
}

/** Write (or replace) M365_NATIVE_MCP_AGENT_ID in an env file, keeping the rest. */
export function writeAgentIdToEnvFile(file, agentId) {
  const line = `M365_NATIVE_MCP_AGENT_ID=${agentId}`;
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = existing.split("\n");
  let replaced = false;
  const next = lines.map((l) => {
    if (/^\s*M365_NATIVE_MCP_AGENT_ID=/.test(l)) {
      replaced = true;
      return line;
    }
    return l;
  });
  if (!replaced) {
    if (next.length && next[next.length - 1] === "") next.splice(next.length - 1, 0, line);
    else next.push(line);
  }
  let text = next.join("\n");
  if (!text.endsWith("\n")) text += "\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o600 });
  // writeFileSync's mode only applies on create; chmod so an existing env file
  // is locked down too (it names the agent).
  chmodSync(file, 0o600);
}

function parseArgs(argv) {
  const args = { env: argv[0], origin: undefined, envFile: undefined, name: undefined, appId: undefined, newAppId: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--origin") args.origin = argv[++i];
    else if (a === "--agent-env") args.envFile = argv[++i];
    else if (a === "--name") args.name = argv[++i];
    else if (a === "--app-id") args.appId = argv[++i];
    else if (a === "--new-app-id") args.newAppId = true;
    else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  return args;
}

function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer); }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.env !== "dev" && args.env !== "prod") { console.error("[install] the first argument must be dev or prod"); process.exit(1); }
  if (!args.origin) { console.error("[install] pass --origin <https url>"); process.exit(1); }
  args.envFile ??= join(homedir(), ".config", "opencode-m365", "harness", `${args.env}.env`);

  // Build the ZIP.
  const buildArgs = ["scripts/da-app/build-copilot-harness.mjs", args.env, "--origin", args.origin];
  if (args.name) buildArgs.push("--name", args.name);
  if (args.appId) buildArgs.push("--app-id", args.appId);
  if (args.newAppId) buildArgs.push("--new-app-id");
  execFileSync("node", buildArgs, { cwd: REPO, stdio: "inherit" });

  const zipRel = `scripts/da-app/out/copilot-harness-${args.env}.zip`;
  console.log("");
  for (const line of uploadSteps(zipRel)) console.log(line);
  console.log("");

  let agentId = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    agentId = (await prompt("Paste the full agent id (T_<guid>.copilotHarnessAgent): ")).trim();
    if (isValidAgentId(agentId)) break;
    console.error("[install] that does not look like T_<guid>.copilotHarnessAgent; try again.");
    agentId = "";
  }
  if (!agentId) { console.error("[install] no valid agent id entered; nothing written."); process.exit(1); }

  writeAgentIdToEnvFile(args.envFile, agentId);
  console.log(`[install] wrote M365_NATIVE_MCP_AGENT_ID to ${args.envFile}`);

  // Grant the agent's tools "Always allow" (step 7b) so native turns run without
  // a per-call confirmation. The agent name is the built package name.
  const name = args.name ?? defaultHarnessName(args.env);
  console.log(`[install] granting tool permissions for ${JSON.stringify(name)} …`);
  try {
    const result = await runHarnessGrant({ agentName: name });
    console.log(`[install] tool permissions: scope=${result.scope}; after=${JSON.stringify(result.after)}`);
    if (result.scope === "none") {
      console.error(`[install] could not confirm a granted row${result.error ? `: ${result.error}` : ""}; grant by hand in Settings → Data controls, or re-run \`pnpm harness:grant ${args.env}\` (artifacts saved next to the browser profile).`);
    }
  } catch (err) {
    console.error(`[install] tool-permission grant failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`[install] grant by hand in Settings → Data controls, or re-run \`pnpm harness:grant ${args.env}\`.`);
  }
}

// Only run the CLI when invoked directly, not when imported by the test.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
