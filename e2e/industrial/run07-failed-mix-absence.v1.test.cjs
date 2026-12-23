'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateNoMixCounts } = require('./run07-failed-mix-absence.v1.cjs');
const { validateFailedMixHistory } = require('./run07-pre-mix-history.v1.cjs');
const { createHash } = require('node:crypto');
test('absence proof refuses any persisted preparation, input or queue',()=>{
  assert.doesNotThrow(()=>validateNoMixCounts({preparations:'0',inputs:'0',queues:'0'}));
  for(const counts of [{preparations:1,inputs:0,queues:0},{preparations:0,inputs:1,queues:0},
    {preparations:0,inputs:0,queues:1},{preparations:0,inputs:0},{preparations:null,inputs:0,queues:0}]) {
    assert.throws(()=>validateNoMixCounts(counts),{code:'RUN07_FAILED_MIX_UNSAFE'});
  }
});
test('only the exact single armed source MIX can follow the linked pre-MIX journal',()=>{
  const previousBytes=Buffer.from('journal 11\n'), initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',guards:60};
  const proof={orderId:3,uuid:'order',childQrs:{1:'child'},sha256:'proof'};
  const expectedArm={event:'UI_WRITE_DISPATCH_ARMED',operation:'MIX',formulaId:2,formulaCode:'SOURCE',containerQr:'EXT-1',inputCount:1,inputQrCodes:['child']};
  const events=[{...initialEvent,resumedFromSha256:createHash('sha256').update(previousBytes).digest('hex'),fulfilledOrderProof:proof},
    {event:'ODC_FULFILLED_READBACK_VERIFIED',uuid:proof.uuid,orderId:proof.orderId},expectedArm];
  const input={previousBytes,initialEvent,proof,expectedArm,journal:{events}};
  assert.equal(validateFailedMixHistory(input),true);
  for(const journal of [{events:events.slice(0,2)},{events:[...events,{event:'PERSISTED_READBACK_VERIFIED',operation:'MIX'}]},
    {events:[events[0],events[1],{...expectedArm,formulaId:9}]},{events:[{...events[0],resumedFromSha256:'bad'},events[1],expectedArm]}]) {
    assert.throws(()=>validateFailedMixHistory({...input,journal}),{code:'RUN07_FAILED_MIX_UNSAFE'});
  }
});
