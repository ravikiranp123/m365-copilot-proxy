// Build the checked-in Copilot Harness definitions; reuse the native MCP icons.
// Production: M365_PROXY_KEY_FILE=... node scripts/da-app/build-remote-mcp-probe.mjs
// Development: same command with https://copilot-harness-dev.ravimakes.com
// Agentic (dev origin, own app and definitions): same command with `agentic`
// Optional positional arguments: HTTPS origin or environment name, version, ZIP filename.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, mkdtempSync, renameSync, rmSync, lstatSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Pinned production definitions and icons (ported from experiments/integration 535e369).
const productionReference = join(here, 'harness-prod');
const repository = resolve(here, '../..');
const members = ['manifest.json', 'declarativeAgent.json', 'ai-plugin.json', 'color.png', 'outline.png'];
const environments = {
  production: {
    origin: 'https://copilot-harness.ravimakes.com',
    appId: '83281b5e-791c-4b44-8f04-638ec45b2ea9',
    name: 'Workspace Assistant US', agentId: 'copilotHarnessAgent', actionId: 'workspaceTools', namespace: 'workspace',
    directory: 'pkg-remote-mcp-prod', zipName: 'copilot-harness.zip',
  },
  development: {
    origin: 'https://copilot-harness-dev.ravimakes.com',
    appId: '61b5a977-568f-4940-9b1f-c9a48f96dca0',
    name: 'Workspace Assistant Dev', agentId: 'copilotHarnessAgent', actionId: 'workspaceTools', namespace: 'workspace',
    directory: 'pkg-remote-mcp-dev', zipName: 'copilot-harness-dev.zip',
  },
  // Shares the production origin (and its key), so it is chosen by name, never by origin.
  agentic: {
    origin: 'https://copilot-harness.ravimakes.com',
    appId: 'd3f3f9b5-52f2-45d6-85c0-113399c5e209',
    name: 'Workspace Assistant EU', agentId: 'copilotHarnessAgenticAgent', actionId: 'workspaceToolsAgentic', namespace: 'workspace',
    directory: 'pkg-remote-mcp-agentic', zipName: 'copilot-harness-agentic.zip',
    reference: join(here, 'harness-agentic'), version: '1.0.1', byNameOnly: true,
  },
};

function ignored(path) {
  try { execFileSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: repository, stdio: 'pipe' }); }
  catch { throw new Error('Generated credential artifacts must be Git-ignored.'); }
  const tracked = execFileSync('git', ['ls-files', '--', path], { cwd: repository, encoding: 'utf8' }).trim();
  if (tracked) throw new Error('Refusing to overwrite a tracked package artifact.');
}

export function buildRemoteMcpPackage({ environment, origin = environments.production.origin, version, zipName, keyFile = process.env.M365_PROXY_KEY_FILE, outputDir = here } = {}) {
  const config = environment
    ? Object.hasOwn(environments, environment) ? environments[environment] : undefined
    : Object.values(environments).find(value => !value.byNameOnly && value.origin === origin);
  if (!config) throw new Error(environment ? `Unknown environment; use one of: ${Object.keys(environments).join(', ')}.` : 'Use the production or development Copilot Harness HTTPS origin.');
  origin = config.origin;
  version ??= config.version ?? '1.1.3';
  const reference = config.reference ?? productionReference;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use a three-part numeric package version.');
  if (!keyFile) throw new Error('Set M365_PROXY_KEY_FILE to the shared protected key file.');
  let key;
  try { key = readFileSync(keyFile, 'utf8').trim(); }
  catch { throw new Error('Cannot read the shared key file.'); }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(key)) throw new Error('The MCP path key must be a URL-safe token of at least 32 characters.');
  const filename = zipName ?? config.zipName;
  if (basename(filename) !== filename || !filename.endsWith('.zip')) throw new Error('ZIP filename must be a local .zip filename.');
  const output = resolve(outputDir);
  const packageDir = join(output, config.directory);
  const zipPath = join(output, filename);
  for (const path of [packageDir, zipPath]) {
    try { if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing a symlink package destination.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  ignored(zipPath);
  for (const member of members) ignored(join(packageDir, member));

  // The harness definitions own identity and metadata. Inject environment and
  // credential details only when generating private package artifacts.
  const manifest = JSON.parse(readFileSync(join(reference, 'manifest.json'), 'utf8'));
  manifest.id = config.appId;
  manifest.version = version;
  manifest.name = { short: config.name, full: config.name };
  manifest.developer.name = 'Workspace Assistant';
  manifest.developer.websiteUrl = origin;
  manifest.developer.privacyUrl = `${origin}/privacy`;
  manifest.developer.termsOfUseUrl = `${origin}/terms`;
  manifest.validDomains = [new URL(origin).hostname];
  manifest.copilotAgents.declarativeAgents = [{ id: config.agentId, file: 'declarativeAgent.json' }];
  const agent = JSON.parse(readFileSync(join(reference, 'agent.json'), 'utf8'));
  agent.name = config.name;
  agent.actions = [{ id: config.actionId, file: 'ai-plugin.json' }];
  const plugin = JSON.parse(readFileSync(join(reference, 'plugin.json'), 'utf8'));
  plugin.name_for_human = 'Workspace Tools';
  plugin.namespace = config.namespace;
  plugin.runtimes[0].spec.url = `${origin}/${key}/mcp`;

  mkdirSync(output, { recursive: true });
  const staging = mkdtempSync(join(output, '.remote-mcp-'));
  chmodSync(staging, 0o700);
  try {
    for (const [name, value] of Object.entries({ 'manifest.json': manifest, 'declarativeAgent.json': agent, 'ai-plugin.json': plugin })) {
      writeFileSync(join(staging, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    }
    for (const name of ['color.png', 'outline.png']) writeFileSync(join(staging, name), readFileSync(join(reference, name)), { mode: 0o600 });
    const stagedZip = join(staging, 'package.zip');
    execFileSync('zip', ['-q', '-j', '-FS', stagedZip, ...members.map(name => join(staging, name))], { stdio: 'pipe' });
    chmodSync(stagedZip, 0o600);
    rmSync(packageDir, { recursive: true, force: true });
    mkdirSync(packageDir, { mode: 0o700 });
    chmodSync(packageDir, 0o700);
    for (const name of members) renameSync(join(staging, name), join(packageDir, name));
    renameSync(stagedZip, zipPath);
    chmodSync(zipPath, 0o600);
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return { packageDir, zipPath, version, agentId: config.agentId, namespace: config.namespace };
}

// RAI A/B test packages: same icons/plugin shape as the agentic reference, but
// each carries ONE variant's instructions and a fresh app/agent identity, so an
// admin-center upload isolates which instruction wording trips RAI validation.
// Identity and the variant instructions are the ONLY things that differ between
// packages; name is neutral ("Harness RAI Test R<n>"), description and
// description_for_model are identical across every package. Output goes to an
// explicit test directory OUTSIDE the repo (never prod/dev/agentic paths), so
// this function never touches the checked-in package artifacts.
const raiTestReference = join(here, 'harness-agentic');
const RAI_TEST_METADATA = {
  description: {
    short: 'Helps with files and commands in a connected workspace.',
    full: 'Connects to a workspace service to read files and run commands for everyday coding tasks.',
  },
  agentDescription: 'Helps with coding tasks in a connected workspace.',
  descriptionForHuman: 'Reads files and runs commands in a connected workspace.',
  descriptionForModel: 'Use the available tools provided by this MCP service to inspect files, run commands, and complete tasks requested in the conversation.',
  namespace: 'workspace',
};

// `namespace` / `nameForHuman` default to the shared harness values; a variant can
// override them so its action doesn't clash with another agent's "workspace" plugin.
export function buildRaiTestPackage({ variant, appId, agentId, actionId, instructions, origin = environments.agentic.origin, version = '1.0.0', keyFile = process.env.M365_PROXY_KEY_FILE, outputDir, namespace = RAI_TEST_METADATA.namespace, nameForHuman = 'Workspace Tools' } = {}) {
  if (!variant || !/^R\d+$/.test(variant)) throw new Error('Pass a variant label like "R0".');
  if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('Pass the variant instructions text.');
  if (instructions.length > 8000) throw new Error(`Instructions for ${variant} exceed 8000 characters (${instructions.length}).`);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId ?? '')) throw new Error('Pass a GUID app id.');
  if (!/^[A-Za-z][A-Za-z0-9]{2,63}$/.test(agentId ?? '')) throw new Error('Pass an alphanumeric agent id.');
  if (!/^[A-Za-z][A-Za-z0-9]{2,63}$/.test(actionId ?? '')) throw new Error('Pass an alphanumeric action id.');
  if (!outputDir) throw new Error('Pass an outputDir for the RAI test packages.');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use a three-part numeric package version.');
  if (!/^[A-Za-z][A-Za-z0-9]{2,63}$/.test(namespace ?? '')) throw new Error('Pass an alphanumeric plugin namespace.');
  if (typeof nameForHuman !== 'string' || !nameForHuman.trim() || nameForHuman.length > 20) throw new Error('Pass a name_for_human of 1-20 characters.');
  if (!keyFile) throw new Error('Set M365_PROXY_KEY_FILE to the shared protected key file.');
  let key;
  try { key = readFileSync(keyFile, 'utf8').trim(); }
  catch { throw new Error('Cannot read the shared key file.'); }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(key)) throw new Error('The MCP path key must be a URL-safe token of at least 32 characters.');

  const name = `Workspace Assistant ${variant}`;
  const output = resolve(outputDir);
  const packageDir = join(output, `pkg-${variant}`);
  const zipPath = join(output, `rai-test-${variant}.zip`);
  for (const path of [packageDir, zipPath]) {
    try { if (lstatSync(path).isSymbolicLink()) throw new Error('Refusing a symlink package destination.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  const manifest = JSON.parse(readFileSync(join(raiTestReference, 'manifest.json'), 'utf8'));
  manifest.id = appId;
  manifest.version = version;
  manifest.name = { short: name, full: name };
  manifest.description = { ...RAI_TEST_METADATA.description };
  manifest.developer.name = 'Workspace Assistant';
  manifest.developer.websiteUrl = origin;
  manifest.developer.privacyUrl = `${origin}/privacy`;
  manifest.developer.termsOfUseUrl = `${origin}/terms`;
  manifest.validDomains = [new URL(origin).hostname];
  manifest.copilotAgents.declarativeAgents = [{ id: agentId, file: 'declarativeAgent.json' }];
  const agent = JSON.parse(readFileSync(join(raiTestReference, 'agent.json'), 'utf8'));
  agent.name = name;
  agent.description = RAI_TEST_METADATA.agentDescription;
  agent.instructions = instructions;
  agent.actions = [{ id: actionId, file: 'ai-plugin.json' }];
  const plugin = JSON.parse(readFileSync(join(raiTestReference, 'plugin.json'), 'utf8'));
  plugin.name_for_human = nameForHuman;
  plugin.description_for_human = RAI_TEST_METADATA.descriptionForHuman;
  plugin.description_for_model = RAI_TEST_METADATA.descriptionForModel;
  plugin.namespace = namespace;
  plugin.runtimes[0].spec.url = `${origin}/${key}/mcp`;

  mkdirSync(output, { recursive: true });
  const staging = mkdtempSync(join(output, '.rai-test-'));
  chmodSync(staging, 0o700);
  try {
    for (const [memberName, value] of Object.entries({ 'manifest.json': manifest, 'declarativeAgent.json': agent, 'ai-plugin.json': plugin })) {
      writeFileSync(join(staging, memberName), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    }
    for (const memberName of ['color.png', 'outline.png']) writeFileSync(join(staging, memberName), readFileSync(join(raiTestReference, memberName)), { mode: 0o600 });
    const stagedZip = join(staging, 'package.zip');
    execFileSync('zip', ['-q', '-j', '-FS', '-X', stagedZip, ...members.map(memberName => join(staging, memberName))], { stdio: 'pipe' });
    chmodSync(stagedZip, 0o600);
    rmSync(packageDir, { recursive: true, force: true });
    mkdirSync(packageDir, { mode: 0o700 });
    chmodSync(packageDir, 0o700);
    for (const memberName of members) renameSync(join(staging, memberName), join(packageDir, memberName));
    renameSync(stagedZip, zipPath);
    chmodSync(zipPath, 0o600);
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return { variant, name, appId, agentId, actionId, version, namespace, nameForHuman, packageDir, zipPath, chars: instructions.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length > 5) throw new Error('Usage: build-remote-mcp-probe.mjs [origin|environment] [version] [zip-filename]');
    const target = process.argv[2];
    const named = target !== undefined && Object.hasOwn(environments, target);
    const result = buildRemoteMcpPackage({ environment: named ? target : undefined, origin: named ? undefined : target, version: process.argv[3], zipName: process.argv[4], outputDir: process.env.M365_PACKAGE_OUTPUT_DIR });
    console.log(`ZIP=${result.zipPath}`);
    console.log(`Version=${result.version}; agent=${result.agentId}; namespace=${result.namespace}`);
    // Do not print the MCP URL: it contains the shared API key.
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Native MCP package build failed.');
    process.exitCode = 1;
  }
}
