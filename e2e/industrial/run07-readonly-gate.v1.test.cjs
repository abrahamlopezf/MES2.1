'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {assertReadOnlyEnvironment,assertSealMode,requestAllowed,assertExistingIngressJournal,safeFailure}=require('./run07-readonly-gate.v1.cjs');
const api='http://127.0.0.1:4001';
test('only local reads and one explicitly opened login are permitted',()=>{
  assert.equal(requestAllowed({url:api+'/api/auth/me',method:'GET'},api,false),true);
  assert.equal(requestAllowed({url:api+'/api/auth/login',method:'POST'},api,true),true);
  for (const [url,method,open] of [[api+'/api/auth/login','POST',false],[api+'/api/auth/login?x=1','POST',true],
    [api+'/api/extrusion/rack/scan','POST',true],[api+'/api/users/1','PATCH',false],
    ['http://example.com/api/auth/login','POST',true],['http://example.com','GET',false],
    [api+'/api/users/1','DELETE',false]]) assert.equal(requestAllowed({url,method},api,open),false);
});
test('requires every linked recovery flag and lease before any browser work',()=>{
  const source=require('node:fs').readFileSync(require.resolve('./run07-readonly-gate.v1.cjs'),'utf8');
  const flags=[...source.matchAll(/'((?:TRACEFLOW_RUN07_)[A-Z_]+)'/g)].map(m=>m[1]);
  const env=Object.fromEntries(flags.map(k=>[k,'1']));
  env.TRACEFLOW_RUN07_READONLY='1';env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE='RUN-07';
  assert.doesNotThrow(()=>assertReadOnlyEnvironment(env));
  for (const flag of flags) { const missing={...env};delete missing[flag];assert.throws(()=>assertReadOnlyEnvironment(missing)); }
  assert.throws(()=>assertReadOnlyEnvironment({...env,TRACEFLOW_INDUSTRIAL_WRITE_LEASE:'other'}));
  assert.equal(assertSealMode({}),false);
  assert.throws(()=>assertSealMode({TRACEFLOW_RUN07_SEAL_READBACK:'1'}));
  assert.equal(assertSealMode({TRACEFLOW_RUN07_READONLY:'1',TRACEFLOW_RUN07_SEAL_READBACK:'1'}),true);
});
test('provisioner requires actual verified health response and rejects normalized or mismatched identities',()=>{
  const {assertTargetHealthReadback}=require('./run07-production-change.provisioner.v5.cjs');
  const {TARGET_IDENTITY}=require('./industrial-target-preflight.cjs');
  const instanceId='a12ef234-5678-4abc-8def-0123456789ab';
  const data={...TARGET_IDENTITY,instanceId,verified:true},response={status:200,body:{data}};
  const normalized=assertTargetHealthReadback(response,instanceId);
  assert.equal(normalized.instanceId,instanceId);assert.equal(normalized.verified,undefined);
  for (const bad of [{status:200,body:{data:normalized}},{status:401,body:{data}},
    {status:200,body:{data:{...data,verified:false}}},{status:200,body:{data:{...data,database:'other'}}},
    {status:200,body:{data:{...data,instanceId:'b12ef234-5678-4abc-8def-0123456789ab'}}}]) {
    assert.throws(()=>assertTargetHealthReadback(bad,instanceId));
  }
});
test('requires exact recovery 20 identity and no additional events',()=>{
  const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07'};
  const pair={sourceQueueId:3,targetQueueId:4,activationEventId:99};
  const ingress={queueId:3,scrapId:1,productionEntries:[{id:1},{id:2}],racks:[{rackId:2},{rackId:1}]};
  const journal={events:[{...initialEvent,resumedFromSha256:'hash',preparedPairProof:pair,ingressProof:ingress},
    {event:'PREPARED_PAIR_READBACK_VERIFIED',...pair},
    {event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_INGRESS',queueId:3,productionEntryIds:[1,2],scrapId:1,
      goodKg:180,estimatedScrapKg:10,remainingKg:60,rackIds:[1,2]}]};
  const args={journal,previousBytesHash:'hash',initialEvent,pair,ingress};
  assert.equal(assertExistingIngressJournal(args),true);
  for (const mutate of [x=>x.journal.events.push({event:'UI_WRITE_DISPATCH_ARMED'}),
    x=>x.previousBytesHash='other',x=>x.journal.events[2].productionEntryIds.pop(),x=>x.journal.events[0].runId='RUN-08']) {
    const copy=structuredClone(args);mutate(copy);assert.throws(()=>assertExistingIngressJournal(copy));
  }
});
test('diagnostics redact credentials and suppress unknown messages',()=>{
  const error=Object.assign(new Error('password=secret123 Bearer abc123 postgres://user:pass@host/db'),{code:'RUN07_TEST'});
  const message=safeFailure(error,'binding').message;
  assert.doesNotMatch(message,/secret123|abc123|user:pass/);
  assert.doesNotMatch(safeFailure(new Error('unlabelled-secret'),'login').message,/unlabelled-secret/);
  const typeError=new TypeError("Cannot read properties of undefined (reading 'id')");
  typeError.stack="TypeError: hidden-secret\n    at buildBinding (C:\\Users\\secret-user\\Demo\\e2e\\industrial\\run07-production-change.provisioner.v5.cjs:154:88)\n    at other (C:\\private\\secret.js:2:1)";
  const diagnostic=safeFailure(typeError,'binding readbacks').message;
  assert.match(diagnostic,/TypeError/);assert.match(diagnostic,/run07-production-change\.provisioner\.v5\.cjs:154:88/);
  assert.match(diagnostic,/reading 'id'/);assert.doesNotMatch(diagnostic,/secret-user|hidden-secret|secret\.js/);
});
