import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify } from './opus-access-probe.mjs';
describe('Opus access stop condition',()=>{
 it('keeps waiting when an empty HTTP 200 hides GptNotAvailable',()=>expect(classify({choices:[{message:{content:''}}]},'Turn result: InvalidRequest (GptNotAvailable)')).toBe('waiting'));
 it('stops on actual response',()=>expect(classify({choices:[{message:{content:'OPUS_ACCESS_OK'}}]},'Turn result: Success')).toBe('responded'));
 it('stops on a different error without claiming access',()=>expect(classify({error:{code:'ClaudeUnavailableForLicense'}},'')).toBe('other-error'));
 it('stops on throttling instead of retrying',()=>expect(classify({},'PerUserThrottled GptNotAvailable')).toBe('throttled'));
});
describe('proxyctl profile creation',()=>{
 it('seeds the installed agent without changing the default profile',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'proxyctl-seed-'));
  try{
   const file=path.join(dir,'profiles.json');
   const id='T_eaf7f8e8-e5a1-d046-5581-b06c4a59ff5e.copilotHarnessAgent';
   const initial={defaultProfile:'ato',profiles:{ato:{port:4142,env:{M365_NATIVE_MCP_AGENT_ID:id}}}};
   fs.writeFileSync(file,JSON.stringify(initial));
   fs.mkdirSync(path.join(dir,'user'));
   fs.writeFileSync(path.join(dir,'user','secrets.json'),JSON.stringify({email:'seedtest@secadvbot.onmicrosoft.com',password:'unused-test-password'}));
   const fakeCli=path.join(dir,'m365');
   fs.writeFileSync(fakeCli,`#!/bin/sh\ncase "$*" in\n *members*post*) touch '${path.join(dir,'member')}' ;;\n *members*) if test -f '${path.join(dir,'member')}'; then echo '{"value":[{"id":"seed-user"}]}'; else echo '{"value":[]}'; fi ;;\n *) echo '{"id":"seed-user","userPrincipalName":"seedtest@secadvbot.onmicrosoft.com"}' ;;\nesac\n`,{mode:0o700});
   const output=execFileSync('proxyctl',['add','m365','seedtest','--port','4198','--data-dir',path.join(dir,'user')],{env:{...process.env,M365_PROFILES_FILE:file,PATH:dir+path.delimiter+process.env.PATH},encoding:'utf8'});
   expect(fs.existsSync(path.join(dir,'member'))).toBe(true);
   expect(output).toContain('Access prerequisite confirmed');
   expect(output).toContain('Manual step 2');
   expect(output).toContain('Manual step 3');
   expect(output).not.toContain('unused-test-password');
   const result=JSON.parse(fs.readFileSync(file,'utf8'));
   expect(result.profiles.seedtest.env.M365_NATIVE_MCP_AGENT_ID).toBe(id);
   expect(result.profiles.ato).toEqual(initial.profiles.ato);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
});
