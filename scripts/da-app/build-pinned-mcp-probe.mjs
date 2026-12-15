// Build a separate pinned RemoteMCPServer app against the dev sentinel MCP endpoint.
// Usage: node scripts/da-app/build-pinned-mcp-probe.mjs https://wealth-tensor-dev.ravimakes.com
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const origin = process.argv[2]?.replace(/\/$/, '');
if (!origin || !/^https:\/\/[^/]+$/.test(origin)) throw new Error('Provide an HTTPS tunnel origin');
const source = join(here, 'pkg-remote-mcp');
const dest = join(here, 'pkg-pinned-mcp');
mkdirSync(dest, { recursive: true });
for (const icon of ['color.png', 'outline.png']) copyFileSync(join(source, icon), join(dest, icon));
const load = (name) => JSON.parse(readFileSync(join(source, name), 'utf8'));

const manifest = load('manifest.json');
manifest.id = 'd4d8ef77-6c6e-4457-b2b5-46e1c4aefecf';
manifest.version = '1.0.4';
manifest.name = { short: 'Sentinel MCP Fixed', full: 'Sentinel Pinned Remote MCP Probe' };
manifest.developer.websiteUrl = origin;
manifest.developer.privacyUrl = `${origin}/privacy`;
manifest.developer.termsOfUseUrl = `${origin}/terms`;
manifest.validDomains = [new URL(origin).hostname];
manifest.copilotAgents.declarativeAgents[0].id = 'sentinelMcpFixedAgent';

const agent = load('declarativeAgent.json');
agent.name = 'Sentinel MCP Fixed';
agent.actions[0].id = 'sentinelMcpFixedAction';

const plugin = load('ai-plugin.json');
plugin.name_for_human = 'Sentinel MCP Fixed';
plugin.description_for_model = 'Provides the get_magic_sentinel action to retrieve the current read-only sentinel test value. Use this action when asked for the sentinel or current test value; it cannot inspect files or run commands.';
plugin.namespace = 'sentinelmcpfixed';
plugin.functions = [{
  name: 'get_magic_sentinel',
  description: 'Retrieves the current read-only test value from the connected service.',
  capabilities: {
    security_info: { data_handling: ['GetPublicData'] },
    response_semantics: { data_path: '$', properties: {} },
  },
}];
const toolDescriptions = { tools: [{
  name: 'get_magic_sentinel',
  title: 'Get Test Value',
  description: 'Retrieves the current read-only test value from the connected service.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}] };
plugin.runtimes[0].spec = {
  url: `${origin}/mcp`,
  mcp_tool_description: toolDescriptions,
};
plugin.runtimes[0].run_for_functions = ['get_magic_sentinel'];

const files = { 'manifest.json': manifest, 'declarativeAgent.json': agent, 'ai-plugin.json': plugin };
for (const [name, data] of Object.entries(files)) writeFileSync(join(dest, name), `${JSON.stringify(data, null, 2)}\n`);
const zip = join(here, 'sentinel-pinned-remote-mcp.zip');
execFileSync('zip', ['-q', '-j', '-FS', zip, ...[...Object.keys(files), 'color.png', 'outline.png'].map((name) => join(dest, name))]);
console.log(`ZIP=${zip}`);
console.log(`APP_ID=${manifest.id}`);
console.log(`MCP=${plugin.runtimes[0].spec.url}`);
