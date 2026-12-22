'use strict';
const {isDeepStrictEqual:equal}=require('node:util');
const {createHash}=require('node:crypto');
const {validateSourceActivationHistory,validateFailedSourceActivation}=require('./run07-source-activation-history.v1.cjs');
function check(ok) { if(!ok) throw Object.assign(new Error('Prepared pair journal history differs.'),{code:'RUN07_PAIR_UNSAFE'}); }
function validatePreparedPairHistory({fourteen,fifteen,sixteen,persistedBytes,initialEvent,sourceProof,extruderId,sessionId,
  targetFormula,targetContainer,targetItems,childQrs,approverId}) {
  const args={initialEvent,freshProof:sourceProof};
  validateSourceActivationHistory({...args,journal:fourteen,previousBytes:persistedBytes});
  validateFailedSourceActivation({...args,journal:fifteen,previousBytes:fourteen.bytes,extruderId,sessionId});
  check(sixteen.events.length===6);
  validateFailedSourceActivation({...args,journal:{events:sixteen.events.slice(0,3)},previousBytes:fifteen.bytes,extruderId,sessionId});
  const [,,,activation,armed,target]=sixteen.events;
  check(activation?.event==='QUEUE_ACTIVATION_READBACK_VERIFIED' && activation.operation==='QUEUE_ACTIVATION' &&
    Number(activation.queueId)===Number(sourceProof.queueId) && Number(activation.extruderId)===Number(extruderId) &&
    activation.qrCode===sourceProof.containerQr && Number(activation.sessionId)===Number(sessionId) && Number(activation.eventId)>0);
  const expected={event:'UI_WRITE_DISPATCH_ARMED',operation:'MIX',formulaId:Number(targetFormula.formulaId),formulaCode:targetFormula.formulaCode,
    containerQr:targetContainer.code,inputCount:6,inputQrCodes:targetItems.map(i=>childQrs[i.materialId])};
  check(equal(armed,expected));
  const a=target?.approval;
  check(target?.event==='PERSISTED_READBACK_VERIFIED' && target.operation==='MIX' && Number(target.formulaId)===Number(targetFormula.formulaId) &&
    target.formulaCode===targetFormula.formulaCode && Number(target.ptiProductId)===Number(targetFormula.ptiProductId) &&
    target.containerQr===targetContainer.code && Number(target.queueId)>0 && target.status==='EN_ESPERA' && Number(target.remainingKg)===250 &&
    Number(target.inputCount)===6 && Number(a?.actorUserId)===Number(initialEvent.supervisorUserId) && Number(a?.approverUserId)===Number(approverId) &&
    Number(a.actorUserId)!==Number(a.approverUserId) && ['SUPERADMIN','ADMIN_GRAL','ADMIN_GENERAL','ADMIN'].includes(a.approverRole) &&
    /^[a-f0-9-]{36}$/i.test(String(a.approvalId)) && Number.isFinite(Date.parse(a.approvedAt)));
  return {queueId:Number(target.queueId),approval:a,activationEventId:Number(activation.eventId)};
}
function validateFailedRackHistory({seventeen,previousBytes,initialEvent,freshProof,rackQr}) {
  check(seventeen?.events?.length===3 && freshProof && typeof rackQr==='string' && rackQr.startsWith('EXT-'));
  const [header,verified,armed]=seventeen.events;
  const {timestamp,resumedFromSha256,preparedPairProof,...identity}=header;
  const {timestamp:ignored,...expected}=initialEvent;
  const unsigned={...preparedPairProof}; delete unsigned.sha256;
  check(header.event==='PREFLIGHT_VERIFIED' && Number.isFinite(Date.parse(timestamp)) &&
    resumedFromSha256===createHash('sha256').update(previousBytes).digest('hex') && equal(identity,expected) &&
    preparedPairProof?.sha256===createHash('sha256').update(JSON.stringify(unsigned)).digest('hex') && equal(preparedPairProof,freshProof));
  check(equal(verified,{event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:freshProof.sourceQueueId,
    targetQueueId:freshProof.targetQueueId,activationEventId:freshProof.activationEventId}) &&
    equal(armed,{event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_CREATE',qrCode:rackQr,maxCapacityPieces:100}));
  return true;
}
function validatePersistedRackHistory({eighteen,seventeen,sixteenBytes,initialEvent,rackQr}) {
  check(eighteen?.events?.length===4 && seventeen?.events?.[0]?.preparedPairProof);
  const proof=seventeen.events[0].preparedPairProof;
  validateFailedRackHistory({seventeen,previousBytes:sixteenBytes,initialEvent,freshProof:proof,rackQr});
  validateFailedRackHistory({seventeen:{events:eighteen.events.slice(0,3)},previousBytes:seventeen.bytes,initialEvent,freshProof:proof,rackQr});
  const v=eighteen.events[3];
  check(v?.event==='PERSISTED_READBACK_VERIFIED' && v.operation==='RACK_CREATE' && v.qrCode===rackQr && Number(v.rackId)>0 &&
    /^RACK-EXT-\d+$/.test(String(v.rackCode)) && Number(v.maxCapacityPieces)===100 && Number(v.currentPieces)===0 &&
    equal(v,{event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_CREATE',qrCode:rackQr,rackId:Number(v.rackId),
      rackCode:v.rackCode,maxCapacityPieces:100,currentPieces:0}));
  return {id:Number(v.rackId),qrCode:rackQr,rackCode:v.rackCode,maxCapacityPieces:100,currentPieces:0};
}
function validateIngressDispatchHistory({nineteen,eighteen,seventeen,sixteenBytes,initialEvent,firstQr,secondQr,sourceFormula}) {
  check(nineteen?.events?.length===5);
  const first=validatePersistedRackHistory({eighteen,seventeen,sixteenBytes,initialEvent,rackQr:firstQr});
  const proof=seventeen.events[0].preparedPairProof;
  validateFailedRackHistory({seventeen:{events:nineteen.events.slice(0,3)},previousBytes:eighteen.bytes,initialEvent,freshProof:proof,rackQr:secondQr});
  const [, , ,created,armed]=nineteen.events;
  check(created?.event==='PERSISTED_READBACK_VERIFIED' && created.operation==='RACK_CREATE' && created.qrCode===secondQr &&
    Number(created.rackId)>0 && Number(created.rackId)!==first.id && /^RACK-EXT-\d+$/.test(String(created.rackCode)) &&
    equal(created,{event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_CREATE',qrCode:secondQr,rackId:Number(created.rackId),
      rackCode:created.rackCode,maxCapacityPieces:100,currentPieces:0}));
  check(equal(armed,{event:'UI_WRITE_DISPATCH_ARMED',operation:'RACK_INGRESS',queueId:proof.sourceQueueId,
    ptiProductId:Number(sourceFormula.ptiProductId),pieces:200,netWeightKg:180,estimatedScrapWeightKg:10,rackQrCodes:[firstQr,secondQr]}));
  return {racks:[first,{id:Number(created.rackId),qrCode:secondQr,rackCode:created.rackCode,maxCapacityPieces:100,currentPieces:0}]};
}
module.exports={validatePreparedPairHistory,validateFailedRackHistory,validatePersistedRackHistory,validateIngressDispatchHistory};
