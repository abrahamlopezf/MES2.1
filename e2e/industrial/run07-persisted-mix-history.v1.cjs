'use strict';
const { createHash }=require('node:crypto');
const { isDeepStrictEqual:equal }=require('node:util');
const { validatePreMixChain, validateFailedMixHistory }=require('./run07-pre-mix-history.v1.cjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
function check(ok) { if(!ok) throw Object.assign(new Error('Persisted source MIX history differs.'),{code:'RUN07_SOURCE_MIX_UNSAFE'}); }
function validatePersistedMixHistory({ sevenBytes, preMixJournals, failed, persisted, initialEvent, expectedArm, expected }) {
  check(failed?.events?.length===3 && persisted?.events?.length===4);
  const historical=failed.events[0].fulfilledOrderProof, unsigned={...historical}; delete unsigned.sha256;
  check(historical && historical.sha256===hash(JSON.stringify(unsigned)) && historical.uuid===expected.orderUuid &&
    equal(historical.childQrs,expected.childQrs));
  const before=validatePreMixChain({previousBytes:sevenBytes,journals:preMixJournals,initialEvent,proof:historical});
  validateFailedMixHistory({previousBytes:before,journal:failed,initialEvent,proof:historical,expectedArm});
  const h=persisted.events[0], {timestamp,resumedFromSha256,fulfilledOrderProof,failedMixAbsenceProof,...identity}=h;
  const {timestamp:ignored,...current}=initialEvent;
  const absenceUnsigned={...failedMixAbsenceProof}; delete absenceUnsigned.sha256;
  check(h.event==='PREFLIGHT_VERIFIED' && Number.isFinite(Date.parse(timestamp)) && resumedFromSha256===hash(failed.bytes) &&
    equal(identity,current) && equal(fulfilledOrderProof,historical) && failedMixAbsenceProof?.sha256===hash(JSON.stringify(absenceUnsigned)) &&
    failedMixAbsenceProof.instanceId===initialEvent.target.instanceId && failedMixAbsenceProof.namespace===initialEvent.namespace &&
    equal(failedMixAbsenceProof.formulaIds,expected.formulaIds) && equal(failedMixAbsenceProof.containerIds,expected.containerIds) &&
    Object.values(failedMixAbsenceProof.counts||{}).length===3 && Object.values(failedMixAbsenceProof.counts).every(n=>Number(n)===0));
  check(equal(persisted.events[1],{event:'ODC_FULFILLED_READBACK_VERIFIED',uuid:historical.uuid,orderId:historical.orderId}) &&
    equal(persisted.events[2],expectedArm));
  const mix=persisted.events[3], approval=mix?.approval;
  check(mix?.event==='PERSISTED_READBACK_VERIFIED' && mix.operation==='MIX' && Number(mix.formulaId)===Number(expected.formulaId) &&
    mix.formulaCode===expected.formulaCode && Number(mix.ptiProductId)===Number(expected.ptiProductId) && mix.containerQr===expectedArm.containerQr &&
    Number.isSafeInteger(Number(mix.queueId)) && Number(mix.queueId)>0 && mix.status==='EN_ESPERA' && Number(mix.remainingKg)===250 &&
    Number(mix.inputCount)===6 && Number(approval?.actorUserId)===Number(expected.actorId) && Number(approval?.approverUserId)===Number(expected.approverId) &&
    Number(approval.actorUserId)!==Number(approval.approverUserId) && ['SUPERADMIN','ADMIN_GRAL','ADMIN_GENERAL','ADMIN'].includes(approval.approverRole) &&
    /^[a-f0-9-]{36}$/i.test(String(approval.approvalId)) && Number.isFinite(Date.parse(approval.approvedAt)));
  return {historical,mix};
}
module.exports={validatePersistedMixHistory};
