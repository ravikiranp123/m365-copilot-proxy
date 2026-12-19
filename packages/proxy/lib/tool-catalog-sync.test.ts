import {test,expect,vi,afterEach} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {ToolCatalogSync,type Tool} from './tool-catalog-sync';
const dirs:string[]=[];afterEach(()=>{vi.unstubAllGlobals();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const tools:Tool[]=[{type:'function',function:{name:'read',parameters:{type:'object'}}}];
function fixture(prepare=vi.fn(async()=>({verified:true,pending:[]}))){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-sync-'));dirs.push(dir);vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'ready'})));const registry={defaultProfile:'a',profiles:{a:{port:4142,env:{M365_NATIVE_MCP_AGENT_ID:'agent'}},b:{port:4147,env:{M365_NATIVE_MCP_AGENT_ID:'agent'}},foreign:{port:4150,env:{M365_NATIVE_MCP_AGENT_ID:'agent'}}}};const deps={registry:()=>registry,domains:async()=>['tenant.test'],email:(name:string)=>name+'@'+(name==='foreign'?'other.test':'tenant.test'),prepare,start:vi.fn(async()=>async()=>{}),statePath:path.join(dir,'state.json'),delay:async()=>{}};return {sync:new ToolCatalogSync(deps),deps,prepare};}
test('new catalog automatically reaches every eligible profile sequentially, excludes foreign tenant',async()=>{let active=0;const call=vi.fn(async()=>{active++;expect(active).toBe(1);await Promise.resolve();active--;return {verified:true,pending:[]};});const {sync}=fixture(call);sync.observe(tools);await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(2));expect(call.mock.calls.map(c=>c[0])).toEqual(['a','b']);});
test('unchanged verified catalog is skipped, one new tool prepares all profiles again',async()=>{const {sync,prepare}=fixture();sync.observe(tools);await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(2));sync.observe(tools);await new Promise(r=>setImmediate(r));expect(prepare).toHaveBeenCalledTimes(2);sync.observe([...tools,{type:'function',function:{name:'bash'}}]);await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(4));});
test('foreground task is not awaited or interrupted by preparation',async()=>{const {sync,prepare}=fixture();const release=sync.enterForeground('a');sync.observe(tools);await new Promise(r=>setImmediate(r));expect(prepare).not.toHaveBeenCalled();release();await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(2));});
test('completed profiles survive controller restart without repeat model preparation',async()=>{const {sync,deps,prepare}=fixture();sync.observe(tools);await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(2));new ToolCatalogSync(deps);await new Promise(r=>setImmediate(r));expect(prepare).toHaveBeenCalledTimes(2);});
test('new catalog arriving during preparation is not dropped',async()=>{
  const hold=Promise.withResolvers<void>();let calls=0;
  const prepare=vi.fn(async()=>{if(++calls===1)await hold.promise;return {verified:true,pending:[]};});
  const {sync}=fixture(prepare);sync.observe(tools);await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(1));
  sync.observe([...tools,{type:'function',function:{name:'bash'}}]);hold.resolve();
  await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(4));
});
test('failed profile does not block other profiles',async()=>{const call=vi.fn(async(name:string)=>name==='a'?{verified:false,pending:['read'],error:'login needed'}:{verified:true,pending:[]});const {sync}=fixture(call);sync.observe(tools);await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(2));expect(call.mock.calls[1][0]).toBe('b');});
test('foreground preemption during worker boot does not burn retry attempts',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-sync-'));dirs.push(dir);
  vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('stopped');}));
  const started=Promise.withResolvers<void>();
  let releaseFg: (()=>void) | undefined;
  const registry={defaultProfile:'a',profiles:{a:{port:4142,env:{M365_NATIVE_MCP_AGENT_ID:'agent'}}}};
  const prepare=vi.fn(async()=>({verified:true,pending:[]}));
  const deps={registry:()=>registry,domains:async()=>['tenant.test'],email:(name:string)=>name+'@tenant.test',prepare,start:vi.fn(async()=>{started.resolve();return async()=>{};}),statePath:path.join(dir,'state.json'),delay:async()=>{releaseFg?.();}};
  const sync=new ToolCatalogSync(deps);
  sync.observe(tools);
  await started.promise;
  releaseFg=sync.enterForeground('a');
  await new Promise(r=>setImmediate(r));
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'ready'})));
  releaseFg();
  await vi.waitFor(()=>expect(prepare).toHaveBeenCalledTimes(1));
});
