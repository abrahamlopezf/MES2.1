'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {validatePersistedMixHistory}=require('./run07-persisted-mix-history.v1.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
const signed=x=>({...x,sha256:hash(JSON.stringify(x))});
const journal=events=>({events,bytes:Buffer.from(events.map(e=>JSON.stringify(e)).join('\n')+'\n')});
function fixture() {
  const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',namespace:'TEST_ONLY',target:{instanceId:'instance'}};
  const historical=signed({instanceId:'instance',orderId:3,uuid:'order',items:[],childQrs:{1:'child'}});
  const sevenBytes=Buffer.from('journal7'); let previousBytes=sevenBytes; const preMixJournals=[];
  const pre=()=>({...initialEvent,resumedFromSha256:hash(previousBytes),fulfilledOrderProof:historical});
  const readback={event:'ODC_FULFILLED_READBACK_VERIFIED',uuid:'order',orderId:3};
  for(let i=0;i<4;i++){const j=journal([pre(),readback]);preMixJournals.push(j);previousBytes=j.bytes;}
  const expectedArm={event:'UI_WRITE_DISPATCH_ARMED',operation:'MIX',formulaId:28,formulaCode:'SOURCE',containerQr:'EXT-1',inputCount:6,inputQrCodes:['child']};
  const failed=journal([pre(),readback,expectedArm]);
  const absence=signed({instanceId:'instance',namespace:'TEST_ONLY',formulaIds:[28,29],containerIds:[37,38],childQrIds:[41],
    counts:{preparations:'0',inputs:'0',queues:'0'}});
  const expected={orderUuid:'order',childQrs:{1:'child'},formulaIds:[28,29],containerIds:[37,38],formulaId:28,formulaCode:'SOURCE',ptiProductId:7,actorId:20,approverId:21};
  const mix={event:'PERSISTED_READBACK_VERIFIED',operation:'MIX',formulaId:28,formulaCode:'SOURCE',ptiProductId:7,containerQr:'EXT-1',queueId:3,
    status:'EN_ESPERA',remainingKg:250,inputCount:6,approval:{actorUserId:20,approverUserId:21,approverRole:'ADMIN_GENERAL',
      approvalId:'a'.repeat(36),approvedAt:'2026-12-15T10:00:00Z'}};
  const persisted=journal([{...initialEvent,resumedFromSha256:hash(failed.bytes),fulfilledOrderProof:historical,failedMixAbsenceProof:absence},readback,expectedArm,mix]);
  return {sevenBytes,preMixJournals,failed,persisted,initialEvent,expectedArm,expected};
}
test('persisted MIX history requires linked absence, exact arm, approval and readback',()=>{
  assert.equal(validatePersistedMixHistory(fixture()).mix.queueId,3);
  for(const mutate of [x=>x.persisted.events.push({event:'MIX'}),x=>x.persisted.events[0].resumedFromSha256='wrong',
    x=>x.persisted.events[3].status='ACTIVA',x=>x.persisted.events[3].approval.approverUserId=20,
    x=>x.persisted.events[3].queueId=0,x=>x.expectedArm={...x.expectedArm,formulaId:29}]) {
    const x=fixture();mutate(x);assert.throws(()=>validatePersistedMixHistory(x));
  }
});
