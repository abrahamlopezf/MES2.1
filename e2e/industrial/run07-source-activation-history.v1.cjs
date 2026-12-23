'use strict';
const {createHash}=require('node:crypto');
const {isDeepStrictEqual:equal}=require('node:util');
const hash=x=>createHash('sha256').update(x).digest('hex');
function check(ok) { if (!ok) throw Object.assign(new Error('Source activation recovery history differs.'),{code:'RUN07_SOURCE_MIX_UNSAFE'}); }
function validateSourceActivationHistory({journal,previousBytes,initialEvent,freshProof}) {
  check(journal?.events?.length===2 && freshProof && journal.events[0]?.event==='PREFLIGHT_VERIFIED');
  const {timestamp,resumedFromSha256,sourceMixProof,...identity}=journal.events[0];
  const {timestamp:ignored,...expected}=initialEvent;
  const unsigned={...sourceMixProof}; delete unsigned.sha256;
  check(Number.isFinite(Date.parse(timestamp)) && resumedFromSha256===hash(previousBytes) && equal(identity,expected) &&
    sourceMixProof?.sha256===hash(JSON.stringify(unsigned)) && equal(sourceMixProof,freshProof) && sourceMixProof.status==='EN_ESPERA');
  check(equal(journal.events[1],{event:'SOURCE_MIX_PERSISTED_READBACK_VERIFIED',queueId:sourceMixProof.queueId,
    preparationId:sourceMixProof.preparationId,containerQr:sourceMixProof.containerQr}));
  return true;
}
function validateFailedSourceActivation({journal,previousBytes,initialEvent,freshProof,extruderId,sessionId}) {
  check(journal?.events?.length===3);
  validateSourceActivationHistory({journal:{events:journal.events.slice(0,2)},previousBytes,initialEvent,freshProof});
  const armed=journal.events[2];
  check(equal(armed,{event:'QUEUE_ACTIVATION_DISPATCH_ARMED',operation:'QUEUE_ACTIVATION',queueId:freshProof.queueId,
    extruderId:Number(extruderId),qrCode:freshProof.containerQr,sessionId:Number(sessionId)}));
  // freshProof must be produced by proveSourceMix, which requires the exact
  // waiting queue, original preparation, no production and no activation event.
  return true;
}
module.exports={validateSourceActivationHistory,validateFailedSourceActivation};
