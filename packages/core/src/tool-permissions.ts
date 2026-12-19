import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { z } from 'zod';
import type { Page } from 'playwright';
import { loadSecrets, withProfileBrowser } from './auth.js';
import { createLogger } from './log.js';
const log = createLogger('tool-permissions');
export interface PermissionTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface PermissionResult { agentId: string; user: string; verified: string[]; pending: string[]; error?: string; attempts?: number; scope?: 'group' | 'wildcard' | 'tool' }
export type PermissionRunner = (agentId: string, tools: PermissionTool[]) => Promise<PermissionResult>;
/** Retry only propagation gaps, never identity/login/UI failures or model turns. */
export async function retryPendingPermissions(runner: PermissionRunner, agentId: string, tools: PermissionTool[], options = { attempts: 4, delayMs: 10_000 }): Promise<PermissionResult> {
  if (!Number.isInteger(options.attempts) || options.attempts < 1 || !Number.isFinite(options.delayMs) || options.delayMs < 0) throw new Error('Invalid permission retry limits');
  for (let attempt = 1; ; attempt++) {
    const result = await runner(agentId, tools);
    if (!result.pending.length || result.error || attempt === options.attempts) return { ...result, attempts: attempt };
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, options.delayMs);
    await promise;
  }
}
export function toolFingerprint(tool: PermissionTool): string {
  const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => [k, stable(v)])) : value;
  return createHash('sha256').update(JSON.stringify(stable(tool))).digest('hex');
}
export class PermissionQueue {
  private tools = new Map<string, Map<string, PermissionTool>>();
  private grants = new Map<string, string>();
  private dirty = new Set<string>();
  private running?: Promise<void>;
  private results = new Map<string, PermissionResult>();
  constructor(private runner: PermissionRunner, private save: (results: PermissionResult[], observed: Record<string,string>, catalog: Record<string,PermissionTool[]>) => void = () => {}, initial: Record<string,PermissionTool[]> = {}) {
    for(const [agentId,tools] of Object.entries(initial)) this.tools.set(agentId,new Map(tools.map(tool=>[tool.name,tool])));
  }
  observe(agentId: string, tools: PermissionTool[]): void {
    if (!tools.length) return;
    const catalog = this.tools.get(agentId) ?? new Map<string, PermissionTool>();
    for (const tool of tools) { catalog.set(tool.name, tool); if (this.grants.get(`${agentId}/${tool.name}`) !== toolFingerprint(tool)) this.dirty.add(agentId); }
    this.tools.set(agentId, catalog);
    if (!this.running && this.dirty.size) {
      this.running = this.run().finally(() => { this.running = undefined; });
    }
  }
  private async run(): Promise<void> {
    while (this.dirty.size) {
      const agentId = this.dirty.values().next().value!; this.dirty.delete(agentId);
      const tools = [...this.tools.get(agentId)!.values()];
      let result: PermissionResult;
      try { result = await retryPendingPermissions(this.runner, agentId, tools); } catch(error) { result = { agentId, user: '', verified: [], pending: tools.map(t=>t.name), error: error instanceof Error ? error.message : String(error) }; }
      this.results.set(agentId, result);
      for (const name of result.verified) { const tool = tools.find(t=>t.name===name); if(tool) this.grants.set(`${agentId}/${name}`, toolFingerprint(tool)); }
      const observed = Object.fromEntries([...this.tools].flatMap(([id, catalog])=>[...catalog.values()].map(tool=>[`${id}/${tool.name}`,toolFingerprint(tool)])));
      try { this.save([...this.results.values()], observed, Object.fromEntries([...this.tools].map(([id,catalog])=>[id,[...catalog.values()]]))); } catch(error) { log.error(`Cannot persist consent verification: ${String(error)}`); }
    }
  }
  async wait(): Promise<PermissionResult[]> { while(this.running) await this.running; return [...this.results.values()]; }
}
async function openPermissions(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings and more', exact: true }).first().click({timeout:20000});
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Data controls', exact: true }).click();
  await page.getByRole('button', { name: 'Tool Permissions, Manage tool permissions', exact: true }).click();
  await page.getByRole('button', { name: 'Copilot Harness', exact: true }).click({timeout:20000});
}
export async function reconcilePermissions(agentId: string, tools: PermissionTool[]): Promise<PermissionResult> {
  if (agentId !== process.env.M365_NATIVE_MCP_AGENT_ID) throw new Error('Consent agent does not match the configured profile agent');
  return withProfileBrowser(async(page, user)=>{
    await openPermissions(page);
    const dialog=page.getByRole('dialog').last();
    const selectors=dialog.getByRole('combobox');
    for(let i=0;i<await selectors.count();i++) {
      const selector=selectors.nth(i);
      if((await selector.innerText()).trim()==='Always allow') continue;
      await selector.click();
      await page.getByRole('option',{name:'Always allow',exact:true}).click();
    }
    // Reopen the saved list; do not treat successful clicks as verified grants.
    await dialog.getByRole('button',{name:'Back',exact:true}).click();
    await page.getByRole('button',{name:'Copilot Harness',exact:true}).click();
    const saved=page.getByRole('dialog').last();
    const groupPermission=saved.getByRole('combobox',{name:'Permission for Workspace Tools',exact:true});
    if(await groupPermission.count()===1 && (await groupPermission.innerText()).trim()==='Always allow') {
      return {agentId,user,verified:tools.map(tool=>tool.name),pending:[],scope:'group'};
    }
    const wildcardPermission=saved.getByRole('combobox',{name:'Permission for * (Workspace Tools)',exact:true});
    if(await wildcardPermission.count()===1 && (await wildcardPermission.innerText()).trim()==='Always allow') {
      return {agentId,user,verified:tools.map(tool=>tool.name),pending:[],scope:'wildcard'};
    }
    const verified:string[]=[];
    for(const tool of tools) {
      const names=[tool.name, `workspace_${tool.name}`];
      let found=false;
      for(const name of names) {
        const row=saved.getByRole('listitem').filter({has:page.getByText(name,{exact:true})});
        if(await row.count()) {
          if((await row.getByRole('combobox').allTextContents()).some(value=>value.trim()==='Always allow')) found=true;
        }
      }
      if(found) verified.push(tool.name);
    }
    const pending=tools.filter(t=>!verified.includes(t.name)).map(t=>t.name);
    if(pending.length && process.env.M365_BROWSER_PROFILE) {
      const dir=dirname(process.env.M365_BROWSER_PROFILE);
      writeFileSync(join(dir,'permission-pending.html'),await page.content(),{mode:0o600});
      await page.screenshot({path:join(dir,'permission-pending.png')});
    }
    return {agentId,user,verified,pending,scope:'tool'};
  });
}
let queue: PermissionQueue | undefined;
function instance(): PermissionQueue {
  if(!queue) {
    const browser=process.env.M365_BROWSER_PROFILE;
    const file=browser?join(dirname(browser),'tool-permissions.json'):undefined;
    const user=loadSecrets()?.email;
    const schema=z.object({user:z.string(),catalog:z.record(z.string(),z.array(z.object({name:z.string(),description:z.string(),inputSchema:z.record(z.string(),z.unknown())}))).default({})});
    let initial: Record<string,PermissionTool[]> = {};
    if(file && existsSync(file)) {
      const stored=schema.parse(JSON.parse(readFileSync(file,'utf8')));
      if(stored.user===user) initial=stored.catalog;
    }
    queue = new PermissionQueue(reconcilePermissions,(results,observed,catalog)=>{
      if(!file) throw Error('No profile browser directory');
      const state={user,observed,catalog,results,checkedAt:new Date().toISOString()};
      mkdirSync(dirname(file),{recursive:true,mode:0o700});
      const tmp=file+'.tmp';writeFileSync(tmp,JSON.stringify(state,null,2),{mode:0o600});renameSync(tmp,file);
    },initial);
    // Stored grants are evidence, not authority: each new worker verifies again.
  }
  return queue;
}
export function observeToolPermissions(agentId:string, tools:PermissionTool[]):void { instance().observe(agentId,tools); }
export function awaitToolPermissions():Promise<PermissionResult[]> { return instance().wait(); }
