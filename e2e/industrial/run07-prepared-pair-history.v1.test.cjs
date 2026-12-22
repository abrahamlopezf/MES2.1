'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto');
const {validatePreparedPairHistory,validateFailedRackHistory,validatePersistedRackHistory,validateIngressDispatchHistory}=require('./run07-prepared-pair-history.v1.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
function fixture() {
  const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',supervisorUserId:20,runId:'RUN-07'};
  const sourceProof={queueId:3,preparationId:2,containerQr:'EXT-000000032',status:'EN_ESPERA'};
  sourceProof.sha256=hash(JSON.stringify(sourceProof));
  const persistedBytes=Buffer.from('persisted');
  const header=bytes=>({...initialEvent,resumedFromSha256:hash(bytes),sourceMixProof:sourceProof});
  const fourteen={events:[header(persistedBytes),{event:'SOURCE_MIX_PERSISTED_READBACK_VERIFIED',queueId:3,preparationId:2,
    containerQr:sourceProof.containerQr}],bytes:Buffer.from('14')};
  const arm={event:'QUEUE_ACTIVATION_DISPATCH_ARMED',operation:'QUEUE_ACTIVATION',queueId:3,extruderId:2,qrCode:sourceProof.containerQr,sessionId:4};
  const fifteen={events:[header(fourteen.bytes),fourteen.events[1],arm],bytes:Buffer.from('15')};
  const targetFormula={formulaId:29,formulaCode:'TEST-B',ptiProductId:9},targetContainer={code:'EXT-000000033'};
  const targetItems=Array.from({length:6},(_,i)=>({materialId:1905+i,quantity:1}));
  const childQrs=Object.fromEntries(targetItems.map((x,i)=>[x.materialId,`CHILD${i}`]));
  const sixteen={events:[header(fifteen.bytes),fourteen.events[1],arm,
    {...arm,event:'QUEUE_ACTIVATION_READBACK_VERIFIED',eventId:99},
    {event:'UI_WRITE_DISPATCH_ARMED',operation:'MIX',formulaId:29,formulaCode:'TEST-B',containerQr:targetContainer.code,
      inputCount:6,inputQrCodes:targetItems.map(i=>childQrs[i.materialId])},
    {event:'PERSISTED_READBACK_VERIFIED',operation:'MIX',formulaId:29,formulaCode:'TEST-B',ptiProductId:9,
      containerQr:targetContainer.code,queueId:4,status:'EN_ESPERA',remainingKg:250,inputCount:6,
      approval:{actorUserId:20,approverUserId:21,approverRole:'ADMIN_GENERAL',approvalId:'a'.repeat(36),approvedAt:'2026-12-15T10:00:00Z'}}]};
  return {fourteen,fifteen,sixteen,persistedBytes,initialEvent,sourceProof,extruderId:2,sessionId:4,targetFormula,targetContainer,
    targetItems,childQrs,approverId:21};
}
test('requires the exact linked activation and target mix history',()=>{
  assert.equal(validatePreparedPairHistory(fixture()).queueId,4);
  for(const mutate of [x=>x.sixteen.events.pop(),x=>x.sixteen.events[3].queueId++,x=>x.sixteen.events[4].inputQrCodes.pop(),
    x=>x.sixteen.events[5].approval.approverUserId=20,x=>x.fifteen.bytes=Buffer.from('changed'),
    x=>x.sixteen.events.push({event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_CREATE'})]) {
    const x=fixture();mutate(x);assert.throws(()=>validatePreparedPairHistory(x));
  }
});

test('rack recovery requires the exact single armed attempt and unchanged fresh pair',()=>{
  function failed() {
    const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07'},previousBytes=Buffer.from('16');
    const freshProof={sourceQueueId:3,targetQueueId:4,activationEventId:99}; freshProof.sha256=hash(JSON.stringify(freshProof));
    const seventeen={events:[{...initialEvent,resumedFromSha256:hash(previousBytes),preparedPairProof:{...freshProof}},
      {event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:3,targetQueueId:4,activationEventId:99},
      {event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_CREATE',qrCode:'EXT-000000039',maxCapacityPieces:100}]};
    return {initialEvent,previousBytes,freshProof,seventeen,rackQr:'EXT-000000039'};
  }
  assert.equal(validateFailedRackHistory(failed()),true);
  for(const mutate of [x=>x.rackQr='EXT-000000040',x=>x.freshProof.targetQueueId=9,x=>x.previousBytes=Buffer.from('other'),
    x=>x.seventeen.events.push({event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_CREATE'}),x=>x.seventeen.events[2].operation='RACK_INGRESS']) {
    const x=failed();mutate(x);assert.throws(()=>validateFailedRackHistory(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});

test('persisted rack recovery binds both journals and never repeats a completed rack',()=>{
  function persisted() {
    const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07'},sixteenBytes=Buffer.from('16');
    const proof={sourceQueueId:3,targetQueueId:4,activationEventId:99}; proof.sha256=hash(JSON.stringify(proof));
    const header=bytes=>({...initialEvent,resumedFromSha256:hash(bytes),preparedPairProof:{...proof}});
    const verified={event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:3,targetQueueId:4,activationEventId:99};
    const armed={event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_CREATE',qrCode:'EXT-000000039',maxCapacityPieces:100};
    const seventeen={events:[header(sixteenBytes),verified,armed],bytes:Buffer.from('17')};
    const eighteen={events:[header(seventeen.bytes),verified,armed,{event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_CREATE',
      qrCode:armed.qrCode,rackId:1,rackCode:'RACK-EXT-000000039',maxCapacityPieces:100,currentPieces:0}]};
    return {initialEvent,sixteenBytes,seventeen,eighteen,rackQr:armed.qrCode};
  }
  assert.equal(validatePersistedRackHistory(persisted()).id,1);
  for(const mutate of [x=>x.eighteen.events[3].currentPieces++,x=>x.eighteen.events[3].qrCode='OTHER',
    x=>x.seventeen.bytes=Buffer.from('other'),x=>x.eighteen.events.push({event:'UI_WRITE_DISPATCH_ARMED'})]) {
    const x=persisted();mutate(x);assert.throws(()=>validatePersistedRackHistory(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});

test('persisted ingress recovery requires exactly two rack journals and one dispatch',()=>{
  function ingress() {
    const initialEvent={timestamp:'2026-12-15T10:00:00Z',event:'PREFLIGHT_VERIFIED',runId:'RUN-07'},sixteenBytes=Buffer.from('16');
    const proof={sourceQueueId:3,targetQueueId:4,activationEventId:99};proof.sha256=hash(JSON.stringify(proof));
    const header=bytes=>({...initialEvent,resumedFromSha256:hash(bytes),preparedPairProof:{...proof}});
    const verified={event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:3,targetQueueId:4,activationEventId:99};
    const firstQr='EXT-000000039',secondQr='EXT-000000040',sourceFormula={ptiProductId:8};
    const arm=qrCode=>({event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_CREATE',qrCode,maxCapacityPieces:100});
    const created=(qrCode,rackId)=>({event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_CREATE',qrCode,rackId,
      rackCode:`RACK-EXT-00000000${rackId}`,maxCapacityPieces:100,currentPieces:0});
    const seventeen={events:[header(sixteenBytes),verified,arm(firstQr)],bytes:Buffer.from('17')};
    const eighteen={events:[header(seventeen.bytes),verified,arm(firstQr),created(firstQr,1)],bytes:Buffer.from('18')};
    const nineteen={events:[header(eighteen.bytes),verified,arm(secondQr),created(secondQr,2),
      {event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_INGRESS',queueId:3,ptiProductId:8,pieces:200,netWeightKg:180,
        estimatedScrapWeightKg:10,rackQrCodes:[firstQr,secondQr]}]};
    return {initialEvent,sixteenBytes,seventeen,eighteen,nineteen,firstQr,secondQr,sourceFormula};
  }
  assert.deepEqual(validateIngressDispatchHistory(ingress()).racks.map(r=>r.id),[1,2]);
  for(const mutate of [x=>x.nineteen.events.pop(),x=>x.nineteen.events.push({event:'UI_WRITE_DISPATCH_ARMED'}),
    x=>x.nineteen.events[4].queueId++,x=>x.nineteen.events[3].rackId=1,x=>x.eighteen.bytes=Buffer.from('other'),
    x=>x.nineteen.events[4].rackQrCodes.reverse()]) {
    const x=ingress();mutate(x);assert.throws(()=>validateIngressDispatchHistory(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});
