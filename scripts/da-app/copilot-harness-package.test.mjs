import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRemoteMcpPackage } from './build-remote-mcp-probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../.probe-runtime/native-package-test');
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123';
afterEach(() => rmSync(root, { recursive: true, force: true }));
function options() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const keyFile = join(root, 'key');
  writeFileSync(keyFile, key, { mode: 0o600 });
  return { keyFile, outputDir: join(root, 'output') };
}
function json(zipPath, name) {
  return JSON.parse(execFileSync('unzip', ['-p', zipPath, name], { encoding: 'utf8' }));
}

describe('native MCP builder using the existing agent package', () => {
  it('preserves the working native declarations and protects the production package', () => {
    const result = buildRemoteMcpPackage(options());
    const manifest = json(result.zipPath, 'manifest.json');
    const agent = json(result.zipPath, 'declarativeAgent.json');
    const plugin = json(result.zipPath, 'ai-plugin.json');
    const originalManifest = JSON.parse(readFileSync(join(here, 'pkg-remote-mcp/manifest.json'), 'utf8'));
    const originalAgent = JSON.parse(readFileSync(join(here, 'pkg-remote-mcp/declarativeAgent.json'), 'utf8'));
    const originalPlugin = JSON.parse(readFileSync(join(here, 'pkg-remote-mcp/ai-plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(originalManifest.manifestVersion);
    expect(manifest.permissions).toEqual(originalManifest.permissions);
    expect(manifest.name.short).toBe('Copilot Harness');
    expect(manifest.copilotAgents.declarativeAgents).toEqual([{ id: 'copilotHarnessAgent', file: 'declarativeAgent.json' }]);
    expect(agent.$schema).toBe(originalAgent.$schema);
    expect(agent.instructions).toBe(originalAgent.instructions);
    expect(agent.actions).toEqual([{ id: 'workspaceTools', file: 'ai-plugin.json' }]);
    expect(plugin.schema_version).toBe(originalPlugin.schema_version);
    expect(plugin.description_for_model).toBe(originalPlugin.description_for_model);
    expect(plugin.functions).toEqual(originalPlugin.functions);
    expect(plugin.namespace).toBe('workspace');
    expect(plugin.runtimes).toEqual([{ type: 'RemoteMCPServer', auth: { type: 'None' }, spec: { url: `https://copilot-harness.ravimakes.com/${key}/mcp` }, run_for_functions: ['*'] }]);
    expect(execFileSync('unzip', ['-Z1', result.zipPath], { encoding: 'utf8' }).trim().split('\n').sort()).toEqual(['ai-plugin.json', 'color.png', 'declarativeAgent.json', 'manifest.json', 'outline.png']);
    expect(lstatSync(result.zipPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(result.packageDir).mode & 0o777).toBe(0o700);
    for (const name of ['manifest.json', 'declarativeAgent.json', 'ai-plugin.json', 'color.png', 'outline.png']) expect(lstatSync(join(result.packageDir, name)).mode & 0o777).toBe(0o600);
  });
  it('uses a separate development app with the harness identity and same key', () => {
    const opts = options();
    const prod = buildRemoteMcpPackage(opts);
    const dev = buildRemoteMcpPackage({ ...opts, origin: 'https://copilot-harness-dev.ravimakes.com' });
    const manifest = json(dev.zipPath, 'manifest.json');
    const plugin = json(dev.zipPath, 'ai-plugin.json');
    expect(manifest.id).toBe('61b5a977-568f-4940-9b1f-c9a48f96dca0');
    expect(manifest.id).not.toBe(json(prod.zipPath, 'manifest.json').id);
    expect(manifest.name.short).toBe('Copilot Harness Dev');
    expect(manifest.copilotAgents.declarativeAgents[0].id).toBe('copilotHarnessAgent');
    expect(plugin.namespace).toBe('workspace');
    expect(plugin.runtimes[0].spec.url).toBe(`https://copilot-harness-dev.ravimakes.com/${key}/mcp`);
  });
  it('rejects missing or malformed credentials before creating output', () => {
    const opts = options();
    expect(() => buildRemoteMcpPackage({ ...opts, keyFile: join(root, 'missing') })).toThrow('Cannot read');
    writeFileSync(opts.keyFile, 'invalid/key');
    expect(() => buildRemoteMcpPackage(opts)).toThrow('URL-safe');
    expect(existsSync(opts.outputDir)).toBe(false);
  });
  it('rejects other origins and unsafe artifact filenames', () => {
    const opts = options();
    expect(() => buildRemoteMcpPackage({ ...opts, origin: 'https://evil.example' })).toThrow('HTTPS origin');
    expect(() => buildRemoteMcpPackage({ ...opts, zipName: '../outside.zip' })).toThrow('local .zip');
    expect(() => buildRemoteMcpPackage({ ...opts, version: 'bad' })).toThrow('numeric');
    expect(existsSync(opts.outputDir)).toBe(false);
  });
  it('does not overwrite a symlink destination', () => {
    const opts = options();
    mkdirSync(opts.outputDir);
    const target = join(root, 'target');
    mkdirSync(target);
    symlinkSync(target, join(opts.outputDir, 'pkg-remote-mcp-prod'));
    expect(() => buildRemoteMcpPackage(opts)).toThrow('symlink');
    expect(lstatSync(target).isDirectory()).toBe(true);
  });
  it('prints the ZIP path but not the secret-bearing endpoint', () => {
    const opts = options();
    const stdout = execFileSync(process.execPath, [join(here, 'build-remote-mcp-probe.mjs')], { cwd: here, env: { ...process.env, M365_PROXY_KEY_FILE: opts.keyFile, M365_PACKAGE_OUTPUT_DIR: opts.outputDir }, encoding: 'utf8' });
    expect(stdout).toContain('ZIP=');
    expect(stdout).not.toContain(key);
    expect(stdout).not.toContain('https://');
  });
});
