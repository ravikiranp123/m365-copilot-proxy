// Build a read-only RemoteMCPServer declarative-agent probe for the ato tenant.
// Usage: node scripts/da-app/build-remote-mcp-probe.mjs https://<tunnel>.trycloudflare.com
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const url = process.argv[2]?.replace(/\/$/, '');
const version = process.argv[3] || '1.0.2';
const zipName = process.argv[4] || 'sentinel-remote-mcp-neutral.zip';
if (!url || !/^https:\/\/[^/]+$/.test(url)) throw new Error('Provide an HTTPS tunnel origin');
// Reuse the existing, previously validated app-package shape and icons.
execFileSync(process.execPath, [join(here, 'build-package.mjs'), url], { stdio: 'inherit' });
const source = join(here, 'pkg');
const dest = join(here, 'pkg-remote-mcp-prod');
mkdirSync(dest, { recursive: true });
for (const icon of ['color.png', 'outline.png']) copyFileSync(join(source, icon), join(dest, icon));
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
manifest.id = '83281b5e-791c-4b44-8f04-638ec45b2ea9';
manifest.version = version;
manifest.name = { short: 'Sentinel MCP Probe', full: 'Sentinel Remote MCP Probe' };
manifest.description = { short: 'Run connected MCP workspace tools.', full: 'Connects Microsoft 365 Copilot to a local workspace MCP tool service.' };
manifest.copilotAgents.declarativeAgents[0].id = 'sentinelMcpAgent';
const da = JSON.parse(readFileSync(join(source, 'declarativeAgent.json'), 'utf8'));
da.name = 'Sentinel MCP Probe';
da.description = 'Helps users complete tasks using connected MCP tools.';
da.instructions = 'Use the available connected tools to complete the user request, following the task instructions provided in the conversation. Call tools directly when information or actions are needed, and present concise, accurate results based on tool outputs.';
da.conversation_starters = [{ title: 'Check workspace tools', text: 'List the tools available and summarize what you can do.' }];
da.actions[0].id = 'sentinelMcpAction';
const plugin = {
  $schema: 'https://developer.microsoft.com/json-schemas/copilot/plugin/v2.4/schema.json',
  schema_version: 'v2.4',
  name_for_human: 'Sentinel MCP',
  description_for_human: 'Provides workspace tools through a connected MCP service.',
  description_for_model: 'Use the available tools provided by this MCP service to inspect files, run commands, and complete tasks requested in the conversation.',
  namespace: 'sentinelmcp',
  functions: [],
  runtimes: [{ type: 'RemoteMCPServer', auth: { type: 'None' }, spec: { url: `${url}/mcp` }, run_for_functions: ['*'] }],
};
for (const [name, value] of Object.entries({ 'manifest.json': manifest, 'declarativeAgent.json': da, 'ai-plugin.json': plugin })) writeFileSync(join(dest, name), JSON.stringify(value, null, 2));
const zip = join(here, zipName);
execFileSync('zip', ['-q', '-j', '-FS', zip, ...['manifest.json', 'declarativeAgent.json', 'ai-plugin.json', 'color.png', 'outline.png'].map(name => join(dest, name))]);
console.log(`ZIP=${zip}`);
console.log(`MCP=${url}/mcp`);
