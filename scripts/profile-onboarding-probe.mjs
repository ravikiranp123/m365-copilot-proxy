#!/usr/bin/env node
// Directory probes only: no model requests, app uploads or trial renewal.
import { execFileSync } from 'node:child_process';
import { mkdirSync, appendFileSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
const SKU = '606b54a9-78d8-4298-ad8b-df6ef4481c80';
const TENANT_DOMAIN = '@secadvbot.onmicrosoft.com';

export function licenseState(user, details, sku = SKU) {
  const license = user.assignedLicenses?.find(x => x.skuId === sku);
  const errors = (user.licenseAssignmentStates ?? []).filter(x => x.skuId === sku && (x.state === 'Error' || x.state === 'ActiveWithError' || (x.error && x.error !== 'None')));
  const plans = details.find(x => x.skuId === sku)?.servicePlans ?? [];
  const enabled = plans.filter(x => x.appliesTo === 'User' && !license?.disabledPlans?.includes(x.servicePlanId));
  const status = errors.length ? 'failed' : !license ? 'unassigned' : enabled.length && enabled.every(x => x.provisioningStatus === 'Success') ? 'directory-provisioned' : 'pending';
  return { status, plans, errors };
}

export async function watchLicense(observe, { timeoutMs, intervalMs, record, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const start = now();
  while (true) {
    const observation = await observe();
    record({ ...observation, elapsedMs: now() - start });
    if (['directory-provisioned', 'failed'].includes(observation.status)) return observation.status;
    if (now() - start >= timeoutMs) return 'timeout';
    await sleep(Math.min(intervalMs, timeoutMs - (now() - start)));
  }
}

function graph(path, method = 'get', body) {
  const args = ['request', '--url', `https://graph.microsoft.com/v1.0/${path}`, '--method', method, '--output', 'json'];
  if (body) args.push('--body', JSON.stringify(body), '--content-type', 'application/json');
  const output = execFileSync('m365', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return output ? JSON.parse(output) : undefined;
}
function collection(path) {
  const items = [];
  let next = path;
  while (next) {
    const page = graph(next);
    items.push(...page.value);
    const url = page['@odata.nextLink'];
    if (url && !url.startsWith('https://graph.microsoft.com/v1.0/')) throw new Error('Unexpected Graph pagination origin');
    next = url?.slice('https://graph.microsoft.com/v1.0/'.length);
  }
  return items;
}

async function main() {
  const { values: o } = parseArgs({ options: {
    mode: { type: 'string' }, user: { type: 'string' }, apply: { type: 'boolean', default: false },
    'group-id': { type: 'string' }, 'create-group': { type: 'boolean', default: false },
    'timeout-seconds': { type: 'string', default: '2700' }, 'interval-seconds': { type: 'string', default: '60' },
  }, strict: true });
  if (!['license', 'deployment'].includes(o.mode) || !o.user?.toLowerCase().endsWith(TENANT_DOMAIN)) throw new Error('Use --mode license|deployment --user <secadvbot UPN>');
  const timeoutMs = Number(o['timeout-seconds']) * 1000;
  const intervalMs = Number(o['interval-seconds']) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(intervalMs) || intervalMs < 1000) throw new Error('Invalid polling deadline or interval');
  const userPath = `users/${encodeURIComponent(o.user)}`;
  const readUser = () => graph(`${userPath}?$select=id,userPrincipalName,usageLocation,assignedLicenses,licenseAssignmentStates`);
  const user = readUser();
  if (user.userPrincipalName.toLowerCase() !== o.user.toLowerCase()) throw new Error('Resolved user does not match requested identity');
  const dir = resolve('.probe-runtime/profile-onboarding');
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  const log = resolve(dir, `${o.mode}-${user.id}.jsonl`);
  const record = event => {
    const line = JSON.stringify({ at: new Date().toISOString(), userId: user.id, ...event });
    appendFileSync(log, line + '\n', { mode: 0o600 }); chmodSync(log, 0o600);
    console.log(line);
  };
  record({ event: 'baseline', user });
  if (o.mode === 'license') {
    if (!user.usageLocation) throw new Error('Set the correct usageLocation first; this probe does not guess it');
    if (o.apply && !user.assignedLicenses?.some(x => x.skuId === SKU)) {
      const sku = collection('subscribedSkus').find(x => x.skuId === SKU);
      if (!sku || sku.capabilityStatus !== 'Enabled' || sku.prepaidUnits.enabled <= sku.consumedUnits) throw new Error('No enabled available viral SKU seats');
      graph(`${userPath}/assignLicense`, 'post', { addLicenses: [{ skuId: SKU, disabledPlans: [] }], removeLicenses: [] });
      record({ event: 'assignment-accepted', skuId: SKU });
    }
    const status = await watchLicense(async () => licenseState(readUser(), collection(`${userPath}/licenseDetails`)), { timeoutMs, intervalMs, record });
    record({ event: 'result', status, serviceAccess: 'not-tested' });
    if (status !== 'directory-provisioned') process.exitCode = status === 'failed' ? 1 : 2;
  } else {
    let groupId = o['group-id'];
    if (!groupId && o['create-group']) {
      const filter = encodeURIComponent("displayName eq 'Copilot Harness Users'");
      const groups = collection(`groups?$filter=${filter}&$select=id,displayName,securityEnabled`);
      if (groups.length > 1) throw new Error('Ambiguous group name; use --group-id');
      if (groups.length === 1 && !groups[0].securityEnabled) throw new Error('Existing group is not a security group');
      groupId = groups[0]?.id;
      if (!groupId && o.apply) {
        groupId = graph('groups', 'post', { displayName: 'Copilot Harness Users', mailEnabled: false, mailNickname: 'copilot-harness-users', securityEnabled: true }).id;
        record({ event: 'group-created', groupId });
      }
    }
    if (!groupId) throw new Error('Supply --group-id or --create-group --apply');
    const members = () => collection(`groups/${encodeURIComponent(groupId)}/members?$select=id`);
    let member = members().some(x => x.id === user.id);
    if (!member && o.apply) {
      graph(`groups/${encodeURIComponent(groupId)}/members/$ref`, 'post', { '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${user.id}` });
      member = members().some(x => x.id === user.id);
    }
    record({ event: 'result', groupId, member, agentDeployment: 'not-tested', manualGate: 'Configure this group for both Publish and Deploy in M365 admin center; first-use consent may still be required' });
    if (!member) process.exitCode = 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    // CLI stderr can include token/request details: do not echo it.
    console.error(error.stderr ? 'Microsoft Graph operation failed; check CLI permissions and tenant configuration' : error.message);
    process.exitCode = 1;
  });
}
