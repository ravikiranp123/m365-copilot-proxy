#!/usr/bin/env node
// Build the Copilot Harness declarative-agent ZIP for an env (dev | prod).
//
// Usage:
//   node scripts/da-app/build-copilot-harness.mjs <env> --origin <https url> [--name <display name>]
//     [--app-id <guid>] [--new-app-id]
//
// The app id is generated on the first build of an env and kept under
// $HOME/.config/opencode-m365/harness/<env>.json (0600); later builds reuse it
// and bump the patch version so the admin-center upload updates the same app.
// The proxy key comes from M365_PROXY_KEY_FILE at build time and is injected
// into the keyed /mcp url — never written to a git-tracked file. The ZIP goes to
// scripts/da-app/out/copilot-harness-<env>.zip (0600, git-ignored); the build
// refuses to write an output path that git tracks or does not ignore.
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { buildHarnessPackage, computeAppId, defaultHarnessName, persistAppId, zipBytes } from "./copilot-harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

function parseArgs(argv) {
  const args = { env: argv[0], origin: undefined, name: undefined, seedAppId: undefined, newAppId: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--origin") args.origin = argv[++i];
    else if (a === "--name") args.name = argv[++i];
    else if (a === "--app-id") args.seedAppId = argv[++i];
    else if (a === "--new-app-id") args.newAppId = true;
    else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  return args;
}

function fail(message) {
  console.error(`[harness] ${message}`);
  process.exit(1);
}

/** The proxy key from M365_PROXY_KEY_FILE (or M365_PROXY_KEY). */
function proxyKey() {
  const direct = process.env.M365_PROXY_KEY?.trim();
  if (direct) return direct;
  const path = process.env.M365_PROXY_KEY_FILE?.trim();
  if (!path) fail("set M365_PROXY_KEY_FILE (or M365_PROXY_KEY) so the keyed /mcp url can be built");
  const key = readFileSync(path, "utf8").trim();
  if (!key) fail(`M365_PROXY_KEY_FILE (${path}) is empty`);
  return key;
}

/** Refuse an output path that git tracks or does not ignore. */
function assertOutputIgnored(outPath) {
  const rel = relative(REPO, outPath);
  try {
    const tracked = execFileSync("git", ["ls-files", "--error-unmatch", rel], { cwd: REPO, stdio: ["ignore", "ignore", "ignore"] });
    void tracked;
    fail(`${rel} is tracked by git; the ZIP carries the proxy key and must stay out of the repo`);
  } catch {
    // Not tracked: good.
  }
  // git check-ignore exits 1 (throws) when the path is NOT ignored; treat that as
  // the not-ignored failure with a friendly message, not a raw stack trace.
  let ignored = "";
  try {
    ignored = execFileSync("git", ["check-ignore", rel], { cwd: REPO, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    ignored = "";
  }
  if (!ignored) fail(`${rel} is not git-ignored; add it to .gitignore before building`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.env !== "dev" && args.env !== "prod") fail("the first argument must be dev or prod");
  if (!args.origin || !/^https:\/\//.test(args.origin)) fail("pass --origin <https url>");

  const key = proxyKey();
  // Compute the id/version but don't persist yet: a failed build must not consume
  // a patch version (F19).
  const { appId, version } = computeAppId(args.env, { seedAppId: args.seedAppId, newAppId: args.newAppId });
  const name = args.name ?? defaultHarnessName(args.env);

  const outDir = join(HERE, "out");
  const outPath = join(outDir, `copilot-harness-${args.env}.zip`);
  assertOutputIgnored(outPath);
  mkdirSync(outDir, { recursive: true });

  const pkg = buildHarnessPackage({ appId, version, origin: args.origin, name, key });
  writeFileSync(outPath, zipBytes(pkg), { mode: 0o600 });
  // writeFileSync's mode only applies on create; chmod so a rebuilt ZIP (which
  // carries the proxy key) stays 0600.
  chmodSync(outPath, 0o600);
  // The build succeeded: now persist the bumped version.
  persistAppId(args.env, { appId, version });

  const host = new URL(args.origin).hostname;
  console.log(`[harness] built ${relative(REPO, outPath)}`);
  console.log(`[harness] env=${args.env} appId=${appId} version=${version} name=${JSON.stringify(name)}`);
  console.log(`[harness] mcp url=${args.origin.replace(/\/+$/, "")}/<key>/mcp  validDomains=${host}`);
}

main();
