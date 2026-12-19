import { describe, it, expect } from 'vitest';
import { licenseState, watchLicense } from './profile-onboarding-probe.mjs';
const sku='sku';
const user={assignedLicenses:[{skuId:sku,disabledPlans:[]}],licenseAssignmentStates:[]};
const plans=[{skuId:sku,servicePlans:[{servicePlanId:'a',appliesTo:'User',provisioningStatus:'Success'}]}];
describe('user license provisioning',()=>{
 it('requires assignment before declaring provisioned',()=>expect(licenseState({},plans,sku).status).toBe('unassigned'));
 it('does not treat empty service plans as success',()=>expect(licenseState(user,[{skuId:sku,servicePlans:[]}],sku).status).toBe('pending'));
 it('waits for pending plans',()=>expect(licenseState(user,[{skuId:sku,servicePlans:[{servicePlanId:'a',appliesTo:'User',provisioningStatus:'PendingProvisioning'}]}],sku).status).toBe('pending'));
 it('ignores explicitly disabled plans but requires a remaining enabled plan',()=>{
  const u={...user,assignedLicenses:[{skuId:sku,disabledPlans:['b']}]};
  expect(licenseState(u,[{skuId:sku,servicePlans:[...plans[0].servicePlans,{servicePlanId:'b',appliesTo:'User',provisioningStatus:'Disabled'}]}],sku).status).toBe('directory-provisioned');
 });
 it('surfaces assignment errors even when plans report success',()=>expect(licenseState({...user,licenseAssignmentStates:[{skuId:sku,state:'Error',error:'CountViolation'}]},plans,sku).status).toBe('failed'));
 it('requires successful user plans, not tenant plans',()=>expect(licenseState(user,[{skuId:sku,servicePlans:[{servicePlanId:'a',appliesTo:'Company',provisioningStatus:'Success'}]}],sku).status).toBe('pending'));
 it('reports directory completion without claiming service access',()=>expect(licenseState(user,plans,sku)).toEqual({status:'directory-provisioned',plans:plans[0].servicePlans,errors:[]}));
});

describe('bounded provisioning observation',()=>{
 it('waits through pending state without assigning again',async()=>{
  let time=0;let calls=0;const records=[];
  const status=await watchLicense(async()=>({status:++calls===3?'directory-provisioned':'pending'}),{timeoutMs:5000,intervalMs:1000,now:()=>time,sleep:async ms=>{time+=ms;},record:x=>records.push(x)});
  expect(status).toBe('directory-provisioned');
  expect(records.map(x=>x.elapsedMs)).toEqual([0,1000,2000]);
 });
 it('reports timeout instead of claiming a slow license is ready',async()=>{
  let time=0;const records=[];
  const status=await watchLicense(async()=>({status:'pending'}),{timeoutMs:2500,intervalMs:1000,now:()=>time,sleep:async ms=>{time+=ms;},record:x=>records.push(x)});
  expect(status).toBe('timeout');expect(records.at(-1).elapsedMs).toBe(2500);
 });
 it('stops immediately on a permanent assignment error',async()=>{
  const status=await watchLicense(async()=>({status:'failed'}),{timeoutMs:5000,intervalMs:1000,record:()=>{},sleep:async()=>{throw Error('must not wait');}});
  expect(status).toBe('failed');
 });
});
