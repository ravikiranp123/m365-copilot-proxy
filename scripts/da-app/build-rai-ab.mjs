// Build the 13 RAI upload A/B test packages (R0..R12) from one inline source.
//
// Each package is identical in icons, plugin shape, name scheme and neutral
// metadata; only the declarativeAgent.json `instructions` and the app/agent
// identity differ, so an admin-center upload isolates which instruction wording
// trips Microsoft's Responsible AI validation.
//
//   M365_PROXY_KEY_FILE=... node scripts/da-app/build-rai-ab.mjs
//
// Variant instructions are read BYTE FOR BYTE from the fenced blocks in
// scripts/da-app/rai-ab/rai-ab-all-in-one.md (owner's single source of truth).
// Identity + expected char counts come from scripts/da-app/rai-ab/variants.json.
// Zips land in ~/.config/opencode-m365/harness/rai-ab (never committed; the MCP
// URL carries the shared key). The checked-in prod/dev/agentic packages are not
// touched. A MANIFEST.md table is written next to the sources.
import { readFileSync, writeFileSync, mkdirSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { buildRaiTestPackage } from './build-remote-mcp-probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const raiDir = join(here, 'rai-ab');
const sourceFile = join(raiDir, 'rai-ab-all-in-one.md');
const variantsFile = join(raiDir, 'variants.json');
const outputDir = process.env.M365_RAI_OUTPUT_DIR || join(homedir(), '.config', 'opencode-m365', 'harness', 'rai-ab');

// Pull the content between `=== R<n>: ... ===` and the next `<<<` ... `>>>`.
// Group 1 is the instructions text, with no trailing newline (the `\n` before
// `>>>` is the fence separator, not part of the instructions).
function extractBlock(markdown, variant) {
  const header = new RegExp(`^=== ${variant}:[^\\n]*===$`, 'm');
  const headerMatch = header.exec(markdown);
  if (!headerMatch) throw new Error(`No header for ${variant}.`);
  const rest = markdown.slice(headerMatch.index + headerMatch[0].length);
  const block = /^<<<\n([\s\S]*?)\n>>>$/m.exec(rest);
  if (!block) throw new Error(`No <<< >>> block for ${variant}.`);
  // Guard against grabbing a later variant's block if a header was malformed.
  if (/^=== R\d+:/m.test(rest.slice(0, block.index))) throw new Error(`Block for ${variant} not found before the next header.`);
  return block[1];
}

function sha256File(path) {
  return new Promise((ok, fail) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', fail).on('data', d => hash.update(d)).on('end', () => ok(hash.digest('hex')));
  });
}

const markdown = readFileSync(sourceFile, 'utf8');
const { order: allOrder, variants } = JSON.parse(readFileSync(variantsFile, 'utf8'));
// `--only R2,R5` rebuilds just those variants and leaves MANIFEST.md alone.
const onlyArg = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const only = onlyArg ? onlyArg.split(',') : null;
if (only) for (const v of only) if (!allOrder.includes(v)) throw new Error(`Unknown variant ${v}.`);
const order = only ? allOrder.filter(v => only.includes(v)) : allOrder;

mkdirSync(join(raiDir, 'sources'), { recursive: true });

const rows = [];
const mismatches = [];
for (const variant of order) {
  const meta = variants[variant];
  if (!meta) throw new Error(`variants.json is missing ${variant}.`);
  const instructions = extractBlock(markdown, variant);
  // Commit the exact per-variant text so the instructions live in git too.
  writeFileSync(join(raiDir, 'sources', `${variant}.txt`), instructions);
  if (instructions.length !== meta.expectedChars) {
    mismatches.push(`${variant}: expected ${meta.expectedChars} chars, extracted ${instructions.length}`);
  }
  const result = buildRaiTestPackage({
    variant,
    appId: meta.appId,
    agentId: meta.agentId,
    actionId: meta.actionId,
    instructions,
    outputDir,
    // Optional per-variant overrides (variants.json): unique action namespace/name, version bump.
    ...(meta.namespace ? { namespace: meta.namespace } : {}),
    ...(meta.nameForHuman ? { nameForHuman: meta.nameForHuman } : {}),
    ...(meta.version ? { version: meta.version } : {}),
  });
  const zipSha = await sha256File(result.zipPath);
  rows.push({ ...result, zipSha, expectedChars: meta.expectedChars, note: meta.note });
  const flag = instructions.length === meta.expectedChars ? 'ok' : 'MISMATCH';
  console.log(`${variant}: ${result.chars} chars (${flag}) v${result.version} ns=${result.namespace} name=${JSON.stringify(result.nameForHuman)} sha256=${zipSha} -> ${result.zipPath}`);
}

if (only) {
  if (mismatches.length) { console.error('CHAR MISMATCHES:\n' + mismatches.join('\n')); process.exit(1); }
  console.log('\n--only: MANIFEST.md not rewritten.');
  process.exit(0);
}

// MANIFEST.md: committed table (variant, zip, app id, agent id, sha256, added text).
const base = extractBlock(markdown, 'R0');
function addedText(variant, instructions) {
  if (variant === 'R0') return '(control; base alone)';
  if (['R1', 'R9', 'R10', 'R11', 'R12'].includes(variant)) return '(whole-text variant; see sources/' + variant + '.txt)';
  // R2..R8 are base + one appended block: the tail after the shared base.
  const tail = instructions.startsWith(base) ? instructions.slice(base.length).replace(/^\n+/, '') : instructions;
  return tail.replace(/\n/g, ' ').trim();
}

const lines = [];
lines.push('# RAI upload A/B packages — manifest');
lines.push('');
lines.push('Built by `scripts/da-app/build-rai-ab.mjs` from `rai-ab-all-in-one.md`');
lines.push(`(sha256 \`${await sha256File(sourceFile)}\`). Zips live in \`~/.config/opencode-m365/harness/rai-ab/\``);
lines.push('(not committed: the MCP URL embeds the shared key). Order: R1, R0, then R2..R12.');
lines.push('');
lines.push('| Variant | Zip | App id | Agent id | Chars | sha256 (zip) | Added / variant text |');
lines.push('| --- | --- | --- | --- | --- | --- | --- |');
for (const r of rows) {
  const inst = readFileSync(join(raiDir, 'sources', `${r.variant}.txt`), 'utf8');
  const added = addedText(r.variant, inst).replace(/\|/g, '\\|');
  const charCell = r.chars === r.expectedChars ? `${r.chars}` : `${r.chars} (exp ${r.expectedChars})`;
  lines.push(`| ${r.variant} | rai-test-${r.variant}.zip | ${r.appId} | ${r.agentId} | ${charCell} | ${r.zipSha} | ${added} |`);
}
lines.push('');
lines.push(mismatches.length ? `**Char-count mismatches:** ${mismatches.join('; ')}` : '**Char counts:** all match the recipe.');
lines.push('');
lines.push('## Required after upload: grant tool permissions (step 7b)');
lines.push('');
lines.push('These packages skip `harness:install` (its agent-id check only accepts `*.copilotHarnessAgent`),');
lines.push('so nothing grants their tools automatically. After deploying a variant, run the grant with the');
lines.push('SAME HOME as the proxy that will serve it, and require `scope` != none before any test run:');
lines.push('');
lines.push('```sh');
for (const r of rows) lines.push(`HOME=<proxy home> pnpm harness:grant dev --name ${JSON.stringify(r.name)}`);
lines.push('```');
lines.push('');
writeFileSync(join(raiDir, 'MANIFEST.md'), lines.join('\n') + '\n');

console.log('\nMANIFEST.md written.');
console.log('\nNEXT (required before testing a deployed variant): grant its tools "Always allow", using the proxy\'s HOME:');
for (const r of rows) console.log(`  HOME=<proxy home> pnpm harness:grant dev --name ${JSON.stringify(r.name)}`);
if (mismatches.length) {
  console.error('CHAR MISMATCHES:\n' + mismatches.join('\n'));
  process.exitCode = 1;
} else {
  console.log('All char counts match the recipe.');
}
