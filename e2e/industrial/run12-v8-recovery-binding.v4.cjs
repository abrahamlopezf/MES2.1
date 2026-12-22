'use strict';

const crypto = require('node:crypto');
const { sealBinding } = require('./run07-production-change.visible.v3.cjs');
const execution = require('./run12-v8-execution-contract.v2.cjs');

function check(value, message) {
  if (!value) throw Object.assign(new Error(`RUN-12 V8 recovery binding refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_BINDING_INVALID',
  });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function createRecoveryBinding({ plan, chain, v3Proof, v2, prior, expectedInstanceId, session,
  actorUserId, queue, approval, containerQr, trace, rack } = {}) {
  check(plan?.runId === 'RUN-12' && chain?.document?.version === 8 && v3Proof?.sha256 &&
    v2?.sha256 && prior?.odcUuid && session?.shift_code && Number(queue?.id) === 7 &&
    Number(actorUserId) > 0 && approval && rack?.qr_code === v3Proof.qr.rackQr,
  'the sealed V8 plan, v2/v3 recovery, open session, queue, approval, or rack proof is incomplete');
  const preparationId = Number(queue.process_preparation_id || trace?.traceable_item?.metadata?.preparation_id);
  const containerTraceableId = Number(trace?.traceable_item?.id);
  const approverUserId = Number(approval.approverUserId || approval.approver_user_id);
  const approvingActorId = Number(approval.actorUserId || approval.actor_user_id || actorUserId);
  const approvalId = String(approval.approvalId || approval.approval_id || '').trim();
  check(Number.isSafeInteger(preparationId) && preparationId > 0 && Number.isSafeInteger(containerTraceableId) &&
    containerTraceableId > 0 && approvingActorId === Number(actorUserId) && approverUserId > 0 &&
    approverUserId !== Number(actorUserId) && approvalId,
  'persisted preparation, trace identity, or distinct approved requester evidence is incomplete');
  const binding = sealBinding({
    format: 'traceflow-industrial-run12-v8-recovery-binding', formatVersion: 3,
    runId: 'RUN-12', status: 'SEALED', testOnly: true, fixtureClass: 'TEST_ONLY',
    marker: 'TEST_ONLY', provenance: 'TEST_ONLY_SYNTHETIC',
    executionKey: plan.executionKey, namespace: plan.fixtureNamespace,
    fixtureNamespace: plan.fixtureNamespace, catalogNamespace: plan.catalogNamespace,
    chainFileSha256: chain.fileSha256, v6ParentChainSha256: chain.parent.fileSha256,
    sourceCheckpoint: { originalPrepSha256: prior.prepSha256, recoveryV1Sha256: prior.recoveryV1Sha256,
      recoveryV2Sha256: v2.sha256, recoveryV3Sha256: v3Proof.sha256, odcUuid: prior.odcUuid,
      childQrSha256: sha256(Buffer.from(JSON.stringify(prior.childQrs))) },
    target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
      owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1',
      instanceId: expectedInstanceId },
    // Keep both the named references object and the fields consumed by the existing v3 contract.
    extruderId: Number(plan.extruderId), formulaId: Number(plan.source.formulaId),
    formulaCode: plan.source.formulaCode, ptiProductId: Number(plan.source.ptiProductId), ptiCode: plan.source.ptiCode,
    references: { extruderId: Number(plan.extruderId), formulaId: Number(plan.source.formulaId),
      formulaCode: plan.source.formulaCode, ptiProductId: Number(plan.source.ptiProductId),
      ptiCode: plan.source.ptiCode, materialIds: plan.references.materialIds.map(Number) },
    shiftSessionId: Number(session.id), shiftCode: String(session.shift_code),
    supervisorUserId: Number(actorUserId), preparationId, queueId: Number(queue.id),
    containerTraceableId, mixtureQr: containerQr, initialKg: 500, remainingKg: 500,
    rackQrCodes: [String(rack.qr_code)], rackIds: [Number(rack.id)], rackId: Number(rack.id), productionEntryIds: [],
    existingQrBatches: { containerBatchId: 22, rackBatchId: 23,
      containerQr, rackQr: String(rack.qr_code), v2JournalSha256: v2.sha256,
      v3JournalSha256: v3Proof.sha256 },
    approval: { actorUserId: Number(actorUserId), approverUserId,
      approverRole: String(approval.approverRole || approval.approver_role_code || ''),
      approvalId, approvedAt: String(approval.approvedAt || approval.approved_at || '') },
  });
  execution.assertBinding({ binding, chain, plan, expectedInstanceId });
  return binding;
}

module.exports = { createRecoveryBinding };
