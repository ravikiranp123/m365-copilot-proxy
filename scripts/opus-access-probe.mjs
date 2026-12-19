#!/usr/bin/env node
// Sequential native-agent requests; stop at the first result other than GptNotAvailable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export function classify(response, wire) {
  if (/TurnBudgetHold|PerUserThrottled|Throttled/.test(wire + JSON.stringify(response))) return 'throttled';
  if (/GptNotAvailable/.test(wire + JSON.stringify(response))) return 'waiting';
  return response.choices?.[0]?.message?.content?.trim() ? 'responded' : 'other-error';
}
async function main() {
  const profile = 'testuser10';
  const dir = path.join(os.homedir(), '.config/opencode-m365/profiles', profile);
  const debug = path.join(dir, 'debug.log');
  const env = { ...process.env, M365_PROFILE: profile, M365_DATA_DIR: dir, M365_LOG_FILE: debug, M365_AVOID_THROTTLING: '1', M365_DEBUG: '1' };
  const key = fs.readFileSync(path.join(os.homedir(), '.config/opencode-m365-gateway/harness.key'), 'utf8').trim();
  const output = '.probe-runtime/profile-onboarding/opus-access-watch.jsonl';
  fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  const record = event => { const line = JSON.stringify({ at: new Date().toISOString(), profile, ...event }); fs.appendFileSync(output, line + '\n', { mode: 0o600 }); console.log(line); };
  const start = Date.now();
  const deadline = start + 45 * 60_000;
  execFileSync('pnpm', ['--silent', 'profiles', 'start', profile], { env, stdio: 'inherit' });
  try {
    for (let attempt = 1; ; attempt++) {
      execFileSync('node', ['scripts/bench/turn-budget.mjs', 'status', '--need', '1'], { env, stdio: 'inherit' });
      const offset = fs.existsSync(debug) ? fs.statSync(debug).size : 0;
      const response = await fetch('http://127.0.0.1:4141/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: `${profile}/claude-opus-4.8`, stream: false,
          tools: [{ type: 'function', function: { name: 'read', description: 'Read a local workspace file when needed.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
          messages: [{ role: 'user', content: 'Reply exactly OPUS_ACCESS_OK. No file access is needed for this model-access check.' }] }),
        signal: AbortSignal.timeout(90_000),
      });
      if (response.headers.get('x-m365-profile') !== profile) throw new Error('Request did not route to testuser10');
      const text = await response.text();
      let body; try { body = JSON.parse(text); } catch { body = { text }; }
      const wire = fs.readFileSync(debug).subarray(offset).toString();
      const state = classify(body, wire);
      const outcomes = wire.split('\n').filter(line => line.includes('Turn result:') || line.includes('Routing:') || line.includes('New session:'));
      record({ attempt, elapsedMs: Date.now() - start, sinceLicenseMs: Date.now() - Date.parse('2026-12-19T12:57:36.709Z'), httpStatus: response.status, state, body, outcomes });
      if (state !== 'waiting') { record({ event: 'stopped', reason: state }); if (state !== 'responded') process.exitCode = 1; break; }
      if (Date.now() >= deadline) { record({ event: 'stopped', reason: 'deadline' }); process.exitCode = 2; break; }
      await new Promise(resolve => setTimeout(resolve, Math.min(60_000, deadline - Date.now())));
    }
  } finally { execFileSync('pnpm', ['--silent', 'profiles', 'stop', profile], { env, stdio: 'inherit' }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
