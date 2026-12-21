#!/usr/bin/env node
// Grant the Copilot Harness agent's tools "Always allow" in Microsoft 365
// Copilot's Data controls (step 7b), as a standalone re-runnable command:
//
//   pnpm harness:grant <dev|prod> [--name <display name>]
//
// It drives the proxy's existing Playwright login browser profile (signing in
// with secrets.json + TOTP when the profile is signed out, via the same
// driveAzureLogin path login uses), opens Settings → Data controls → Tool
// Permissions → the agent, sets every row to "Always allow", and reads the saved
// state back. Run it with the same HOME as the proxy so it finds the account's
// secrets and MSAL cache. The proxy itself never runs this.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultHarnessName } from "./da-app/copilot-harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

/**
 * Run the grant via the built core. Dynamically imported so this module can be
 * imported (by harness-install) without the core build being present at import
 * time. `opts`: `{ agentName, tools? }`.
 */
export async function runHarnessGrant(opts) {
  const { grantToolPermissions } = await import(join(REPO, "packages", "core", "dist", "index.mjs"));
  return grantToolPermissions(opts);
}

function parseArgs(argv) {
  const args = { env: argv[0], name: undefined };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name") args.name = argv[++i];
    else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.env !== "dev" && args.env !== "prod") {
    console.error("[grant] the first argument must be dev or prod");
    process.exit(1);
  }
  const agentName = args.name ?? defaultHarnessName(args.env);
  console.log(`[grant] granting tool permissions for ${JSON.stringify(agentName)} …`);
  const result = await runHarnessGrant({ agentName });
  console.log(`[grant] before: ${JSON.stringify(result.before)}`);
  console.log(`[grant] after:  ${JSON.stringify(result.after)}`);
  console.log(`[grant] scope:  ${result.scope} (attempts=${result.attempts ?? 1})`);
  if (result.scope === "none") {
    console.error(`[grant] no granted row read back${result.error ? `: ${result.error}` : ""}; see artifacts next to the browser profile.`);
    process.exit(1);
  }
}

// Only run the CLI when invoked directly, not when imported by harness-install.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
