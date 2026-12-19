import { describe,it,expect,vi } from 'vitest';
import { withProfileBrowser } from './auth.js';
vi.mock('./auth.js',async()=>({...await vi.importActual<Record<string,unknown>>('./auth.js'),withProfileBrowser:vi.fn()}));
import { PermissionQueue,toolFingerprint,retryPendingPermissions,reconcilePermissions,type PermissionTool } from './tool-permissions.js';
const tool=(name:string):PermissionTool=>({name,description:name,inputSchema:{type:'object',properties:{}}});

describe('saved group-wide permission',()=>{
 it('does not grant absent individual tools when the group is not Always allow',async()=>{
  vi.stubEnv('M365_NATIVE_MCP_AGENT_ID','a');vi.stubEnv('M365_BROWSER_PROFILE','');
  const clickable={click:async()=>{},first(){return this;}};
  const dialog={last(){return this;},getByRole:(role:string,options?:{name?:string})=>role==='combobox'?(options?.name==='Permission for Workspace Tools'?{count:async()=>1,innerText:async()=> 'Ask every time'}:{count:async()=>0}):role==='listitem'?{filter:()=>({count:async()=>0})}:clickable};
  const page={getByRole:(role:string)=>role==='dialog'?dialog:clickable,getByText:()=>({})};
  vi.mocked(withProfileBrowser).mockImplementation(async operation=>operation(page as never,'u'));
  try {expect(await reconcilePermissions('a',[tool('learn')])).toMatchObject({scope:'tool',verified:[],pending:['learn']});}
  finally {vi.unstubAllEnvs();}
 });
 it.each(['group','wildcard'] as const)('verifies missing rows only for exact %s-wide Workspace Tools Always allow',async(scope)=>{
  vi.stubEnv('M365_NATIVE_MCP_AGENT_ID','a');
  const clickable={click:async()=>{},first(){return this;}};
  const group={count:async()=>1,innerText:async()=> 'Always allow'};
  const permissionName=scope==='group'?'Permission for Workspace Tools':'Permission for * (Workspace Tools)';
  const dialog={last(){return this;},getByRole:(role:string,options?:{name?:string})=>role==='combobox'?(options?.name===permissionName?group:{count:async()=>0}):clickable};
  const page={getByRole:(role:string)=>role==='dialog'?dialog:clickable};
  vi.mocked(withProfileBrowser).mockImplementation(async operation=>operation(page as never,'u'));
  try {expect(await reconcilePermissions('a',[tool('ask'),tool('learn')])).toMatchObject({scope,verified:['ask','learn'],pending:[]});}
  finally {vi.unstubAllEnvs();}
 });
});

describe('bounded permission propagation retries',()=>{
 it('retries at ten-second intervals and stops when the row appears',async()=>{
  vi.useFakeTimers();
  try {
    let calls=0;const runner=vi.fn(async()=>({agentId:'a',user:'u',verified:++calls===3?['read']:[],pending:calls===3?[]:['read']}));
    const result=retryPendingPermissions(runner,'a',[tool('read')]);
    await vi.advanceTimersByTimeAsync(9999);expect(runner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(runner).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10000);expect(await result).toMatchObject({verified:['read'],pending:[],attempts:3});expect(runner).toHaveBeenCalledTimes(3);
  } finally {vi.useRealTimers();}
 });
 it('does not retry explicit identity or UI errors',async()=>{
  const runner=vi.fn(async()=>({agentId:'a',user:'',verified:[],pending:['read'],error:'Wrong account'}));expect(await retryPendingPermissions(runner,'a',[tool('read')])).toMatchObject({error:'Wrong account',attempts:1});expect(runner).toHaveBeenCalledTimes(1);
 });
 it('propagates login exceptions without retry',async()=>{
  const runner=vi.fn(async()=>{throw Error('Login failed');});await expect(retryPendingPermissions(runner,'a',[tool('read')])).rejects.toThrow('Login failed');expect(runner).toHaveBeenCalledTimes(1);
 });
 it('keeps unresolved rows pending at the fourth attempt',async()=>{
  const runner=vi.fn(async()=>({agentId:'a',user:'u',verified:['read'],pending:['bash']}));const result=await retryPendingPermissions(runner,'a',[tool('read'),tool('bash')],{attempts:4,delayMs:0});expect(result).toMatchObject({verified:['read'],pending:['bash'],attempts:4});expect(runner).toHaveBeenCalledTimes(4);
 });
});
describe('permission observation queue',()=>{
 it('rechecks after adding exactly one tool, skips unchanged catalogs',async()=>{
  const runner=vi.fn(async(agentId:string,tools:PermissionTool[])=>({agentId,user:'u',verified:tools.map(t=>t.name),pending:[]}));
  const queue=new PermissionQueue(runner);
  queue.observe('a',[tool('read')]);await queue.wait();queue.observe('a',[tool('read')]);await queue.wait();expect(runner).toHaveBeenCalledTimes(1);
  queue.observe('a',[tool('read'),tool('bash')]);await queue.wait();expect(runner.mock.calls[1][1].map(t=>t.name)).toEqual(['read','bash']);
  queue.observe('a',[tool('read'),tool('bash'),tool('grep')]);await queue.wait();expect(runner).toHaveBeenCalledTimes(3);
 });
 it('invalidates an existing grant when its schema changes',async()=>{
  const runner=vi.fn(async(agentId:string,tools:PermissionTool[])=>({agentId,user:'u',verified:tools.map(t=>t.name),pending:[]}));const queue=new PermissionQueue(runner);
  queue.observe('a',[tool('read')]);await queue.wait();queue.observe('a',[{...tool('read'),inputSchema:{type:'object',required:['path']}}]);await queue.wait();expect(runner).toHaveBeenCalledTimes(2);
 });
 it('never converts missing UI entries to verified grants',async()=>{
  vi.useFakeTimers();
  try {
    const runner=vi.fn(async(agentId:string)=>({agentId,user:'u',verified:[],pending:['read']}));const queue=new PermissionQueue(runner);
    queue.observe('a',[tool('read')]);const first=queue.wait();await vi.runAllTimersAsync();expect((await first)[0]).toMatchObject({verified:[],pending:['read'],attempts:4});
    queue.observe('a',[tool('read')]);const second=queue.wait();await vi.runAllTimersAsync();await second;expect(runner).toHaveBeenCalledTimes(8);
  } finally { vi.useRealTimers(); }
 });
 it('coalesces tools arriving during an active browser operation without dropping them',async()=>{
  const hold=Promise.withResolvers<void>();let calls=0;const runner=vi.fn(async(agentId:string,tools:PermissionTool[])=>{if(++calls===1)await hold.promise;return {agentId,user:'u',verified:tools.map(t=>t.name),pending:[]};});const queue=new PermissionQueue(runner);queue.observe('a',[tool('read')]);queue.observe('a',[tool('bash')]);hold.resolve();await queue.wait();expect(runner.mock.calls.at(-1)?.[1].map(t=>t.name)).toEqual(['read','bash']);
 });
 it('hashes schema key ordering consistently',()=>expect(toolFingerprint({...tool('read'),inputSchema:{type:'object',properties:{}}})).toBe(toolFingerprint({...tool('read'),inputSchema:{properties:{},type:'object'}})));
});
