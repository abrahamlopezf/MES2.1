'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { validatePreMixHistory, validatePreMixChain } = require('./run07-pre-mix-history.v1.cjs');
function fixture() {
  const previousBytes=Buffer.from('sealed journal 7\n'), initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07',guards:60};
  const proof={orderId:3,uuid:'test-uuid',childQrs:{1905:'ALM-000000001-SN1'},sha256:'test-proof'};
  const events=[{...initialEvent,resumedFromSha256:createHash('sha256').update(previousBytes).digest('hex'),fulfilledOrderProof:proof},
    {event:'ODC_FULFILLED_READBACK_VERIFIED',uuid:proof.uuid,orderId:proof.orderId}];
  return {previousBytes,initialEvent,proof,events};
}
test('only the exact linked preflight and fulfilled readback can precede MIX',()=>{
  assert.equal(validatePreMixHistory(fixture()),true);
  for (const mutate of [x=>x.events.push({event:'MIX_DISPATCH_ARMED'}),x=>x.events[0].resumedFromSha256='wrong',
    x=>x.initialEvent.guards=59,x=>x.events[1].orderId=4,x=>x.proof={...x.proof,orderId:4},x=>x.previousBytes=Buffer.from('changed')]) {
    const value=fixture(); mutate(value); assert.throws(()=>validatePreMixHistory(value),{code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
  }
});
test('successive pre-MIX attempts must link the immediately previous journal',()=>{
  const first=fixture();
  assert.equal(validatePreMixHistory(first),true);
  const eightBytes=Buffer.from(first.events.map(e=>JSON.stringify(e)).join('\n')+'\n');
  const nine={...first,previousBytes:eightBytes,events:[{...first.events[0],resumedFromSha256:createHash('sha256').update(eightBytes).digest('hex')},first.events[1]]};
  assert.equal(validatePreMixHistory(nine),true);
  assert.throws(()=>validatePreMixHistory({...nine,previousBytes:first.previousBytes}),{code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
  assert.throws(()=>validatePreMixHistory({...nine,events:[...nine.events,{event:'UI_WRITE_DISPATCH_ARMED',operation:'MIX'}]}),
    {code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
});
test('bounded chain checks all four links and rejects any dispatch or skipped parent',()=>{
  const first=fixture(), journals=[];
  let previousBytes=first.previousBytes;
  for(let i=0;i<4;i++) {
    const events=[{...first.events[0],resumedFromSha256:createHash('sha256').update(previousBytes).digest('hex')},first.events[1]];
    const bytes=Buffer.from(events.map(e=>JSON.stringify(e)).join('\n')+'\n');
    journals.push({events,bytes}); previousBytes=bytes;
  }
  const input={previousBytes:first.previousBytes,journals,initialEvent:first.initialEvent,proof:first.proof};
  assert.deepEqual(validatePreMixChain(input),journals[3].bytes);
  assert.throws(()=>validatePreMixChain({...input,journals:[journals[0],journals[2]]}),{code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
  assert.throws(()=>validatePreMixChain({...input,journals:[...journals,journals[2]]}),{code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
  const changed=journals.map(j=>({...j,events:j.events.slice()})); changed[3].events.push({event:'MIX_ARMED'});
  assert.throws(()=>validatePreMixChain({...input,journals:changed}),{code:'RUN07_PRE_MIX_RESUME_UNSAFE'});
});
