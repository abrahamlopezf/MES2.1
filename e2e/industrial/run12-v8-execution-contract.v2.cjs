'use strict';

const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { payloadSha256 } = require('./run07-production-change.visible.v3.cjs');

const V2_RECOVERY_SHA256 = '0714f91a0dcfa2991d1653bff2471455205af574ffc1e70356a360b43233f313';
const CONTRACT = Object.freeze({ inputKg: 500, pieces: 100, goodKg: 90, estimatedScrapKg: 10, remainingKg: 400, netUnitKg: 0.9 });

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 execution refused: ${message}`), { code: 'RUN12_V8_EXECUTION_CONTRACT_INVALID' });
}
function check(value, message) { if (!value) fail(message); }
function norm(value) { return String(value || '').trim().toUpperCase(); }
function near(value, expected, epsilon = 0.001) {
  return Number.isFinite(Number(value)) && Math.abs(Number(value) - Number(expected)) <= epsilon;
}
function positive(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }

function assertBinding({ binding, chain, plan, expectedInstanceId } = {}) {
  const doc = chain?.document;
  check(doc?.version === 8 && doc.status === 'SEALED' && /^[a-f0-9]{64}$/i.test(chain?.fileSha256 || '') &&
    binding?.format === 'traceflow-industrial-run12-v8-recovery-binding' && binding.formatVersion === 3 &&
    binding.status === 'SEALED' && binding.testOnly === true && binding.fixtureClass === 'TEST_ONLY' &&
    binding.marker === 'TEST_ONLY' && binding.provenance === 'TEST_ONLY_SYNTHETIC' &&
    binding.artifactSeal?.algorithm === 'sha256' && binding.artifactSeal.payloadSha256 === payloadSha256(binding),
  'sealed V8 catalog and V3 execution binding are required');
  check(expectedInstanceId && doc.target?.instanceId === expectedInstanceId &&
    Object.entries({ ...TARGET_IDENTITY, instanceId: expectedInstanceId }).every(([key, value]) => binding.target?.[key] === value) &&
    binding.chainFileSha256 === chain.fileSha256 && binding.v6ParentChainSha256 === chain.parent?.fileSha256,
  'V8 chain hash or exact industrial instance identity differs');
  check(plan?.runId === 'RUN-12' && binding.runId === 'RUN-12' &&
    binding.executionKey === plan.executionKey && binding.namespace === plan.fixtureNamespace &&
    binding.fixtureNamespace === plan.fixtureNamespace && binding.catalogNamespace === plan.catalogNamespace &&
    Number(binding.extruderId) === Number(plan.extruderId) &&
    Number(binding.formulaId) === Number(plan.source.formulaId) && binding.formulaCode === plan.source.formulaCode &&
    Number(binding.ptiProductId) === Number(plan.source.ptiProductId) && binding.ptiCode === plan.source.ptiCode &&
    Number(binding.shiftSessionId) > 0 && Number(binding.supervisorUserId) > 0 &&
    Number(binding.preparationId) > 0 && Number(binding.queueId) > 0 && Number(binding.containerTraceableId) > 0 &&
    typeof binding.mixtureQr === 'string' && binding.mixtureQr.length > 0 &&
    near(binding.initialKg, CONTRACT.inputKg) && near(binding.remainingKg, CONTRACT.inputKg) &&
    Array.isArray(binding.references?.materialIds) && binding.references.materialIds.length === 6 &&
    binding.references.materialIds.every((id, i) => Number(id) === Number(plan.references.materialIds[i])) &&
    binding.sourceCheckpoint?.recoveryV2Sha256 === V2_RECOVERY_SHA256 &&
    binding.existingQrBatches?.v2JournalSha256 === V2_RECOVERY_SHA256 &&
    [22, 23].includes(Number(binding.existingQrBatches.containerBatchId)) &&
    [22, 23].includes(Number(binding.existingQrBatches.rackBatchId)) &&
    Number(binding.existingQrBatches.containerBatchId) === 22 && Number(binding.existingQrBatches.rackBatchId) === 23 &&
    binding.existingQrBatches.containerQr === binding.mixtureQr &&
    binding.existingQrBatches.rackQr === binding.rackQrCodes?.[0] &&
    Array.isArray(binding.rackQrCodes) && binding.rackQrCodes.length === 1 &&
    Number(binding.rackIds?.[0]) === Number(binding.rackId) && positive(binding.rackId) &&
    Array.isArray(binding.productionEntryIds) && binding.productionEntryIds.length === 0 &&
    Number(binding.approval?.actorUserId) === Number(binding.supervisorUserId) &&
    positive(binding.approval?.approverUserId) && Number(binding.approval.approverUserId) !== Number(binding.supervisorUserId) &&
    Boolean(binding.approval.approvalId) && typeof binding.shiftCode === 'string' && binding.shiftCode.length > 0,
  'V3 binding is not tied to the exact RUN-12 V8 lane, prior ODC, batch QR identities, open queue and distinct approval');
  return CONTRACT;
}

function assertIngressPayload(payload, binding, plan) {
  check(payload && Number(payload.pti_material_id) === Number(binding.ptiProductId) &&
    Number(payload.extruder_id) === Number(binding.extruderId) &&
    (payload.mixture_qr == null || norm(payload.mixture_qr) === norm(binding.mixtureQr)) &&
    Number(payload.quantity) === CONTRACT.pieces &&
    Number(payload.estimated_scrap_weight_kg) === CONTRACT.estimatedScrapKg &&
    payload.scrap_weight_kg == null && payload.actual_weight_kg == null && payload.weight_kg == null &&
    norm(payload.scrap_reason) === 'DESPERDICIO_OPERATIVO' && norm(payload.scrap_category) === 'OPERATIVA' &&
    norm(payload.scrap_color) === norm(plan.source.color) &&
    norm(payload.rack_qr) === norm(binding.existingQrBatches.rackQr) &&
    norm(payload.shift_code) === norm(binding.shiftCode) &&
    String(payload.notes || '').includes(binding.namespace) && String(payload.notes || '').includes('TEST_ONLY') &&
    /estimated only|estimada/i.test(String(payload.notes || '')),
  'the visible rack-ingress payload must preserve exact V8 PTI, 100 pieces, 10 kg estimate and bound rack; it must not claim a measured scrap value');
  return true;
}

function assertBefore(snapshot, binding) {
  const group = (snapshot.queueGroups || []).find(row => Number(row?.machine?.id) === Number(binding.extruderId));
  const queue = group?.active, balance = snapshot.balance, rack = snapshot.racks?.find(row => Number(row.id) === Number(binding.rackId));
  check(Number(snapshot.shift?.id) === Number(binding.shiftSessionId) && snapshot.shift.status === 'ABIERTO' &&
    snapshot.shift.is_expired === false && !snapshot.shift.handoff_ready_at &&
    Number(snapshot.shift.supervisor_id) === Number(binding.supervisorUserId) &&
    Number(queue?.id) === Number(binding.queueId) && queue.status === 'ACTIVA' &&
    Number(queue.shift_session_id) === Number(binding.shiftSessionId) &&
    Number(queue.process_preparation_id) === Number(binding.preparationId) &&
    Number(queue.formula_id) === Number(binding.formulaId) && Number(queue.output_pti_product_id) === Number(binding.ptiProductId) &&
    norm(queue.consumption_order_qr_id) === norm(binding.mixtureQr) && near(queue.container_remaining_quantity_kg, 500) &&
    Number(snapshot.container?.traceable_item?.id) === Number(binding.containerTraceableId) &&
    near(snapshot.container?.traceable_item?.quantity_current, 500) &&
    near(balance?.batch_size_kg, 500) && near(balance?.good_output_kg, 0) && near(balance?.total_scrap_kg, 0) &&
    near(balance?.remaining_mixture_kg, 500) && Array.isArray(balance?.production_entries) && balance.production_entries.length === 0 &&
    Array.isArray(balance?.scrap_logs) && balance.scrap_logs.length === 0 &&
    Array.isArray(snapshot.logs) && snapshot.logs.length === 0 &&
    rack?.qr_code === binding.existingQrBatches.rackQr && rack.status === 'VACIO' &&
    near(rack.current_quantity, 0) && near(rack.max_capacity, 100),
  'pre-ingress queue, mixture, rack, scrap or production state differs from the V3 binding');
  return true;
}

function assertAfter(snapshot, binding) {
  const group = (snapshot.queueGroups || []).find(row => Number(row?.machine?.id) === Number(binding.extruderId));
  const queue = group?.active, balance = snapshot.balance;
  const entries = balance?.production_entries, logs = snapshot.logs;
  const rack = snapshot.racks?.find(row => Number(row.id) === Number(binding.rackId));
  check(Array.isArray(entries) && entries.length === 1 && Array.isArray(logs) && logs.length === 1 &&
    Array.isArray(balance?.scrap_logs) && balance.scrap_logs.length === 1 && Number(balance.scrap_records_count) === 1,
  'exactly one production entry and one pending estimated scrap record must persist');
  const entry = entries[0], log = logs[0];
  const rackEvent = snapshot.rackTrace?.traceability_events?.find(event => event.event_type === 'PRODUCCION_EXTRUSION' &&
    event.entity_type === 'ExtrusionProductionEntry' && String(event.entity_id) === String(entry.id) &&
    event.metadata?.mixture_qr === binding.mixtureQr);
  const sourceLink = snapshot.rackTrace?.traceability_links?.parents?.find(parent =>
    norm(parent.qrId) === norm(binding.mixtureQr) && parent.link_type === 'TRANSFORMACION');
  const sourceQuantity = String(sourceLink?.quantity || '').trim().split(/\s+/);
  check(Number(entry.pieces) === CONTRACT.pieces && near(entry.net_weight_kg, CONTRACT.goodKg) &&
    Number(entry.queue_id) === Number(binding.queueId) && Number(entry.process_preparation_id) === Number(binding.preparationId) &&
    norm(entry.mixture_qr) === norm(binding.mixtureQr) && Number(entry.rack_id) === Number(binding.rackId) &&
    Number(rack?.current_pti_product_id) === Number(binding.ptiProductId) && near(rack.current_quantity, 100) &&
    Number(queue?.id) === Number(binding.queueId) && near(queue.container_remaining_quantity_kg, CONTRACT.remainingKg) &&
    near(balance.good_output_kg, CONTRACT.goodKg) && near(balance.estimated_scrap_kg, CONTRACT.estimatedScrapKg) &&
    near(balance.actual_scrap_kg, 0) && near(balance.total_scrap_kg, CONTRACT.estimatedScrapKg) &&
    near(balance.remaining_mixture_kg, CONTRACT.remainingKg) && near(balance.unexplained_variance_kg, 0) &&
    norm(log.from_mixture_qr_id) === norm(binding.mixtureQr) && log.category === 'OPERATIVA' &&
    log.reason === 'DESPERDICIO_OPERATIVO' && near(log.estimated_weight_kg, CONTRACT.estimatedScrapKg) &&
    near(log.scrap_weight_kg, CONTRACT.estimatedScrapKg) && log.actual_weight_kg == null &&
    log.actual_weight_method === 'ESTIMADO_POR_EVENTO' && log.weighed_by == null && log.weighed_at == null &&
    log.mixture_consumption_applied === true && Number(log.logged_by) === Number(binding.supervisorUserId) &&
    String(log.notes || '').includes(binding.namespace) &&
    snapshot.rackTrace?.traceable_item?.item_type === 'INTERMEDIATE_PRODUCT' &&
    Number(snapshot.rackTrace.traceable_item.metadata?.pti_product_id) === Number(binding.ptiProductId) &&
    Boolean(rackEvent) && sourceLink && sourceQuantity[1]?.toUpperCase() === 'KG' && near(sourceQuantity[0], 100) &&
    near(sourceLink.quantity_generated, CONTRACT.goodKg) && near(sourceLink.scrap_quantity, CONTRACT.estimatedScrapKg),
  'persisted production, estimated scrap, 400 kg remainder, exact rack allocation or genealogy does not reconcile');
  return Object.freeze({ status: 'PARTIAL', runId: 'RUN-12', outcome: 'VISIBLE_INGRESS_PERSISTED',
    inputKg: CONTRACT.inputKg, goodOutputKg: CONTRACT.goodKg, estimatedScrapKg: CONTRACT.estimatedScrapKg,
    measuredScrapKg: null, remainingKg: CONTRACT.remainingKg, pendingActualWeighing: true,
    physicalEvidence: false, reason: 'The visible ingress route stores estimated scrap. Current approved UI has no per-log weigh action.' });
}

module.exports = { V2_RECOVERY_SHA256, CONTRACT, assertBinding, assertIngressPayload, assertBefore, assertAfter };
