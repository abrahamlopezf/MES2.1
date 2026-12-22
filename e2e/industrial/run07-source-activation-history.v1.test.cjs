'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {validateSourceActivationHistory,validateFailedSourceActivation}=require('./run07-source-activation-history.v1.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
function fixture() {
  const previousBytes=Buffer.from('previous journal'), initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07'};
  const p={queueId:3,preparationId:2,containerQr:'EXT-000000032',status:'EN_ESPERA'};
  p.sha256=hash(JSON.stringify(p));
  const journal={events:[{...initialEvent,resumedFromSha256:hash(previousBytes),sourceMixProof:p},
    {event:'SOURCE_MIX_PERSISTED_READBACK_VERIFIED',queueId:3,preparationId:2,containerQr:p.containerQr}]};
  return {journal,previousBytes,initialEvent,freshProof:{...p}};
}
test('source activation resumes only the exact undispatched linked journal and fresh proof',()=>{
  assert.equal(validateSourceActivationHistory(fixture()),true);
  for(const mutate of [x=>x.journal.events.push({event:'QUEUE_ACTIVATION_DISPATCH_ARMED'}),x=>x.previousBytes=Buffer.from('other'),
    x=>x.freshProof.queueId++,x=>x.journal.events[1].queueId++,x=>x.initialEvent.runId='RUN-08',x=>x.journal.events[0].sourceMixProof.sha256='bad']) {
    const x=fixture();mutate(x);assert.throws(()=>validateSourceActivationHistory(x),{code:'RUN07_SOURCE_MIX_UNSAFE'});
  }
});

test('failed activation recovery requires the exact armed attempt and unchanged fresh proof',()=>{
  function failed() {
    const x=fixture(); x.extruderId=2; x.sessionId=4;
    x.journal.events.push({event:'QUEUE_ACTIVATION_DISPATCH_ARMED',operation:'QUEUE_ACTIVATION',queueId:3,
      extruderId:2,qrCode:'EXT-000000032',sessionId:4});
    return x;
  }
  assert.equal(validateFailedSourceActivation(failed()),true);
  for(const mutate of [x=>x.journal.events.pop(),x=>x.journal.events.push({event:'QUEUE_ACTIVATION_READBACK_VERIFIED'}),
    x=>x.journal.events[2].queueId++,x=>x.sessionId++,x=>x.freshProof.status='ACTIVA',x=>x.previousBytes=Buffer.from('different')]) {
    const x=failed();mutate(x);assert.throws(()=>validateFailedSourceActivation(x),{code:'RUN07_SOURCE_MIX_UNSAFE'});
  }
});
