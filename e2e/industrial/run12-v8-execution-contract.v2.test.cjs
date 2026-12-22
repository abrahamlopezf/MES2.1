'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { sealBinding } = require('./run07-production-change.visible.v3.cjs');
const contract = require('./run12-v8-execution-contract.v2.cjs');

const instanceId = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const key = 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894'.toUpperCase();
const materialIds = [1923, 1924, 1925, 1926, 1927, 1928];
const plan = { runId: 'RUN-12', executionKey: key, fixtureNamespace: `TEST_ONLY:TF-RUN-12-${key}`,
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-CATALOG', extruderId: 5,
  references: { materialIds }, source: { formulaId: 81, formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-A1B2C3D4E5F6',
    ptiProductId: 82, ptiCode: 'TEST_ONLY_V8_PTI_A1B2C3D4E5F6', color: 'AZUL', batchSizeKg: 500 } };
const binding = sealBinding({ format: 'traceflow-industrial-run12-v8-recovery-binding', formatVersion: 3,
  runId: 'RUN-12', status: 'SEALED', testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY',
  provenance: 'TEST_ONLY_SYNTHETIC', executionKey: key, namespace: plan.fixtureNamespace,
  fixtureNamespace: plan.fixtureNamespace, catalogNamespace: plan.catalogNamespace, chainFileSha256: 'a'.repeat(64),
  v6ParentChainSha256: 'b'.repeat(64), sourceCheckpoint: { recoveryV2Sha256: contract.V2_RECOVERY_SHA256 },
  target: { ...TARGET_IDENTITY, instanceId }, extruderId: 5, formulaId: 81, formulaCode: plan.source.formulaCode,
  ptiProductId: 82, ptiCode: plan.source.ptiCode, references: { extruderId: 5, formulaId: 81, formulaCode: plan.source.formulaCode,
    ptiProductId: 82, ptiCode: plan.source.ptiCode, materialIds },
  shiftSessionId: 90, shiftCode: 'TURNO_1', supervisorUserId: 91, preparationId: 92, queueId: 93,
  containerTraceableId: 94, mixtureQr: `${plan.fixtureNamespace}-MIX-QR`, initialKg: 500, remainingKg: 500,
  rackId: 96, rackIds: [96], rackQrCodes: [`${plan.fixtureNamespace}-RACK-QR`], productionEntryIds: [],
  existingQrBatches: { containerBatchId: 22, rackBatchId: 23, containerQr: `${plan.fixtureNamespace}-MIX-QR`,
    rackQr: `${plan.fixtureNamespace}-RACK-QR`, v2JournalSha256: contract.V2_RECOVERY_SHA256 },
  approval: { actorUserId: 91, approverUserId: 99, approverRole: 'ADMIN_GENERAL', approvalId: 'approval-01', approvedAt: '2026-12-15T09:00:00.000Z' } });
const chain = { document: { version: 8, status: 'SEALED', target: { instanceId } }, fileSha256: 'a'.repeat(64), parent: { fileSha256: 'b'.repeat(64) } };
function beforeSnapshot() {
  return { shift: { id: 90, status: 'ABIERTO', is_expired: false, supervisor_id: 91 },
    queueGroups: [{ machine: { id: 5 }, active: { id: 93, status: 'ACTIVA', shift_session_id: 90,
      process_preparation_id: 92, formula_id: 81, output_pti_product_id: 82,
      consumption_order_qr_id: binding.mixtureQr, container_remaining_quantity_kg: 500 } }],
    container: { traceable_item: { id: 94, quantity_current: 500 } },
    balance: { batch_size_kg: 500, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 500,
      production_entries: [], scrap_logs: [] }, logs: [],
    racks: [{ id: 96, qr_code: binding.existingQrBatches.rackQr, status: 'VACIO', current_quantity: 0, max_capacity: 100 }] };
}
function afterSnapshot() {
  const entry = { id: 101, pieces: 100, net_weight_kg: 90, queue_id: 93, process_preparation_id: 92,
    mixture_qr: binding.mixtureQr, rack_id: 96 };
  const log = { id: 102, from_mixture_qr_id: binding.mixtureQr, category: 'OPERATIVA', reason: 'DESPERDICIO_OPERATIVO',
    estimated_weight_kg: 10, scrap_weight_kg: 10, actual_weight_kg: null, actual_weight_method: 'ESTIMADO_POR_EVENTO',
    weighed_by: null, weighed_at: null, mixture_consumption_applied: true, logged_by: 91, notes: binding.namespace };
  return { ...beforeSnapshot(), queueGroups: [{ machine: { id: 5 }, active: { id: 93, status: 'ACTIVA',
      container_remaining_quantity_kg: 400 } }],
    balance: { batch_size_kg: 500, good_output_kg: 90, estimated_scrap_kg: 10, actual_scrap_kg: 0,
      total_scrap_kg: 10, remaining_mixture_kg: 400, unexplained_variance_kg: 0,
      scrap_records_count: 1, production_entries: [entry], scrap_logs: [log] }, logs: [log],
    racks: [{ id: 96, qr_code: binding.existingQrBatches.rackQr, status: 'LLENO', current_quantity: 100,
      max_capacity: 100, current_pti_product_id: 82 }],
    rackTrace: { traceable_item: { item_type: 'INTERMEDIATE_PRODUCT', metadata: { pti_product_id: 82 } },
      traceability_events: [{ event_type: 'PRODUCCION_EXTRUSION', entity_type: 'ExtrusionProductionEntry',
        entity_id: '101', metadata: { mixture_qr: binding.mixtureQr } }],
      traceability_links: { parents: [{ qrId: binding.mixtureQr, link_type: 'TRANSFORMACION',
        quantity: '100.000 KG', quantity_generated: 90, scrap_quantity: 10 }] } } };
}

test('execution binding is sealed to V8, batch 22/23 QRs, RUN-12 queue and distinct approval', () => {
  assert.equal(contract.assertBinding({ binding, chain, plan, expectedInstanceId: instanceId }), contract.CONTRACT);
  for (const change of [
    { ...binding, existingQrBatches: { ...binding.existingQrBatches, containerBatchId: 24 } },
    { ...binding, sourceCheckpoint: { recoveryV2Sha256: 'c'.repeat(64) } },
    { ...binding, rackQrCodes: ['OTHER'] },
    { ...binding, approval: { ...binding.approval, approverUserId: 91 } },
  ]) {
    assert.throws(() => contract.assertBinding({ binding: sealBinding(change), chain, plan, expectedInstanceId: instanceId }));
  }
});

test('visible ingress payload preserves 90 good, 10 estimated and forbids measured-scrap fields', () => {
  const payload = { pti_material_id: 82, extruder_id: 5, mixture_qr: binding.mixtureQr, quantity: 100,
    estimated_scrap_weight_kg: 10, scrap_reason: 'DESPERDICIO_OPERATIVO', scrap_category: 'OPERATIVA',
    scrap_color: 'AZUL', rack_qr: binding.existingQrBatches.rackQr, shift_code: 'TURNO_1',
    notes: `${binding.namespace} TEST_ONLY estimated only, no physical scale reading` };
  assert.equal(contract.assertIngressPayload(payload, binding, plan), true);
  const uiPayload = { ...payload };
  delete uiPayload.mixture_qr;
  assert.equal(contract.assertIngressPayload(uiPayload, binding, plan), true);
  assert.throws(() => contract.assertIngressPayload({ ...payload, scrap_weight_kg: 10 }, binding, plan));
  assert.throws(() => contract.assertIngressPayload({ ...payload, mixture_qr: 'OTHER_MIX' }, binding, plan));
  assert.throws(() => contract.assertIngressPayload({ ...payload, estimated_scrap_weight_kg: 0 }, binding, plan));
  assert.throws(() => contract.assertIngressPayload({ ...payload, quantity: 101 }, binding, plan));
});

test('RUN-12 accepts only exact persisted 500 = 90 good + 10 estimated + 400 remaining and returns PARTIAL', () => {
  assert.equal(contract.assertBefore(beforeSnapshot(), binding), true);
  const outcome = contract.assertAfter(afterSnapshot(), binding);
  assert.equal(outcome.status, 'PARTIAL');
  assert.equal(outcome.pendingActualWeighing, true);
  assert.equal(outcome.goodOutputKg + outcome.estimatedScrapKg + outcome.remainingKg, 500);
  for (const alter of [
    snapshot => { snapshot.balance.remaining_mixture_kg = 399; },
    snapshot => { snapshot.logs[0].actual_weight_kg = 10; },
    snapshot => { snapshot.racks[0].current_quantity = 99; },
    snapshot => { snapshot.rackTrace.traceability_links.parents[0].quantity = '99.000 KG'; },
  ]) {
    const changed = structuredClone(afterSnapshot()); alter(changed);
    assert.throws(() => contract.assertAfter(changed, binding));
  }
});
