'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-recovery-contract.v4.cjs');

const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  v6ChainSha256: '33c11b7b7836c7bf266a685d03ffdf434bc5792097427ca032e4f9ff68293202',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  operationKey: 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-C82BF86F-C3CF-4A0C-BDDE-B005D766B71C',
  originalPrepSha256: '14fc70a0538514a1b71ea54e2a08fe59759c705ac104d214aae54d7a1e426328',
  recoveryV1Sha256: 'd3a5b64a6d00359c6203f67f209ee4aec8992de77f6ff2784d2b3699940ba628',
  odcUuid: '2515823e-5707-43d9-afbc-2ba411b70090', extruderId: 5, formulaId: 34,
  formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-D8142AE7D97A', ptiProductId: 58,
  shiftSessionId: 3, queueId: 7, containerQr: 'EXT-000000053' };

function priorEvents() {
  return [
    { event: 'RECOVERY_V3_PREFLIGHT', runId: 'RUN-12', instanceId: expected.instanceId,
      v8ChainSha256: expected.v8ChainSha256, v6ChainSha256: expected.v6ChainSha256,
      namespace: expected.namespace, operationKey: expected.operationKey, catalogNamespace: expected.catalogNamespace,
      originalPrepSha256: expected.originalPrepSha256, recoveryV1Sha256: expected.recoveryV1Sha256,
      previousRecoveryV2Sha256: contract.V2_JOURNAL_SHA256, guards: 60 },
    { event: 'RECOVERY_V3_LIVE_STATE_VERIFIED', orderUuid: expected.odcUuid, status: 'SURTIDA',
      receiptCount: 6, childCount: 6, fifoChecked: true, extruderId: 5, actorUserId: 20,
      shiftSessionId: 3, guards: 60 },
    { event: 'RECOVERY_V3_EXISTING_QR_REUSED', previousRecoveryV2Sha256: contract.V2_JOURNAL_SHA256,
      containerBatchId: 22, rackBatchId: 23, containerQr: 'EXT-000000053', rackQr: 'EXT-000000054', bothUnassigned: true },
    { event: 'RECOVERY_V3_MIX_BEGIN', runId: 'RUN-12', formulaId: 34, formulaCode: expected.formulaCode,
      inputCount: 6, containerQr: 'EXT-000000053' },
    { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX', runId: 'RUN-12', formulaId: 34, formulaCode: expected.formulaCode,
      containerQrCodes: ['EXT-000000053'], inputQrCodes: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { event: 'PERSISTED_READBACK_VERIFIED', operation: 'MIX', queueId: 7, status: 'EN_ESPERA',
      remainingKg: 500, formulaId: 34, formulaCode: expected.formulaCode, ptiProductId: 58,
      approval: { actorUserId: 20, approverUserId: 21, approverRole: 'ADMIN_GENERAL', approvalId: 'approval-1' } },
    { event: 'QUEUE_ACTIVATION_DISPATCH_ARMED', operation: 'QUEUE_ACTIVATION', queueId: 7, qrCode: 'EXT-000000053',
      extruderId: 5, sessionId: 3 },
    { event: 'RECOVERY_V3_INCOMPLETE_NO_RETRY', code: 'RUN07_QUEUE_ACTIVATION_UNSAFE',
      previousRecoveryV2Sha256: contract.V2_JOURNAL_SHA256 },
    { event: 'V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: expected.v8ChainSha256 },
  ];
}

test('sealed v3 recovery is resumable only from its exact pre-activation journal sequence', () => {
  const proof = contract.verifyV3Events(priorEvents(), expected);
  assert.equal(proof.queueId, 7);
  assert.equal(proof.approval.approverUserId, 21);
  for (const alter of [
    events => { events[5].status = 'ACTIVA'; },
    events => { events[5].remainingKg = 499; },
    events => { events[5].approval.approverUserId = 20; },
    events => { events[6].event = 'QUEUE_ACTIVATION_READBACK_VERIFIED'; },
    events => { events.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'QUEUE_ACTIVATION' }); },
    events => { events[8].guards = 59; },
  ]) {
    const changed = structuredClone(priorEvents());
    alter(changed);
    assert.throws(() => contract.verifyV3Events(changed, expected));
  }
});

test('only the exact waiting RUN-12 queue on an idle machine can continue', () => {
  const groups = [{ machine: { id: 5 }, active: null, waiting: [{ id: 7, status: 'EN_ESPERA',
    extruder_id: 5, formula_id: 34, output_pti_product_id: 58, shift_session_id: 3,
    process_preparation_id: 900, consumption_order_qr_id: 'EXT-000000053' }], paused: [] }];
  const result = contract.assertSingleWaitingQueue(groups, expected);
  assert.equal(Number(result.row.id), 7);
  const bad = structuredClone(groups); bad[0].active = bad[0].waiting[0];
  assert.throws(() => contract.assertSingleWaitingQueue(bad, expected));
  const ambiguous = structuredClone(groups); ambiguous[0].waiting.push({ ...ambiguous[0].waiting[0] });
  assert.throws(() => contract.assertSingleWaitingQueue(ambiguous, expected));
});

test('v3 source balance and genealogy must be untouched before activation', () => {
  const trace = { traceability_links: { parents: Array.from({ length: 6 }, (_, index) => ({ id: index + 1 })) },
    traceability_events: [] };
  const balance = { batch_size_kg: 500, remaining_mixture_kg: 500, good_output_kg: 0,
    total_scrap_kg: 0, actual_scrap_kg: 0, production_entries: [], scrap_logs: [] };
  assert.equal(contract.assertMixBefore({ queue: { id: 7, status: 'EN_ESPERA' }, balance, trace, expected }), true);
  assert.throws(() => contract.assertMixBefore({ queue: { id: 7, status: 'ACTIVA' }, balance, trace, expected }));
  const changed = structuredClone(trace); changed.traceability_links.parents.pop();
  assert.throws(() => contract.assertMixBefore({ queue: { id: 7, status: 'EN_ESPERA' }, balance, trace: changed, expected }));
});

test('post-mix ODC proof checks fulfilled lines and child identities without requiring consumed stock to remain available', () => {
  const ingredients = [
    { materialId: 1923, quantity: 250 }, { materialId: 1924, quantity: 75 },
    { materialId: 1925, quantity: 60 }, { materialId: 1926, quantity: 50 },
    { materialId: 1927, quantity: 40 }, { materialId: 1928, quantity: 25 },
  ];
  const children = Object.fromEntries(ingredients.map((row, index) => [row.materialId, `ALM-${index + 1}-SN1`]));
  const prior = { odcUuid: expected.odcUuid, odcNamespace: 'TEST_ONLY:RUN12', requesterId: 20,
    receipts: ingredients.map((row, index) => ({ materialId: row.materialId, lotId: 100 + index, unitId: 1 })) };
  const order = { uuid: expected.odcUuid, status: 'SURTIDA', notes: prior.odcNamespace, requested_by: 20,
    items: ingredients.map((row, index) => ({ material_id: row.materialId, lote_id: 100 + index, unit_id: 1,
      requested_quantity: row.quantity, fulfilled_quantity: row.quantity,
      child_qr: { qr_code: children[row.materialId] } })) };
  const traceReadbacks = ingredients.map((row, index) => ({ scanned_code: children[row.materialId],
    traceable_item: { id: 500 + index, item_type: 'RAW_MATERIAL_LOT', material_id: row.materialId,
      quantity_initial: row.quantity, quantity_current: 0, status: 'CONSUMIDO' } }));
  const proof = contract.assertFulfilledOrderAfterMix({ order, prior, ingredients, children, traceReadbacks });
  assert.equal(proof.traceableChildCount, 6);
  const changed = structuredClone(order); changed.items[0].fulfilled_quantity = 249;
  assert.throws(() => contract.assertFulfilledOrderAfterMix({ order: changed, prior, ingredients, children, traceReadbacks }));
  const duplicate = { ...children, 1924: children[1923] };
  assert.throws(() => contract.assertFulfilledOrderAfterMix({ order, prior, ingredients, children: duplicate, traceReadbacks }));
});

test('live formula is checked against the sealed six-ingredient 500 kg recipe after source consumption', () => {
  const ingredients = [
    { materialId: 1923, quantity: 250 }, { materialId: 1924, quantity: 75 },
    { materialId: 1925, quantity: 60 }, { materialId: 1926, quantity: 50 },
    { materialId: 1927, quantity: 40 }, { materialId: 1928, quantity: 25 },
  ];
  const detail = { id: 34, code: expected.formulaCode, is_active: true, batch_size_kg: 500,
    items: ingredients.map((row, index) => ({ id: index + 1, material_id: row.materialId,
      required_quantity: row.quantity, unit: 'KG', allowed_material_ids: [row.materialId] })) };
  assert.equal(contract.assertLiveFormulaAfterMix({ detail,
    expected: { formulaId: 34, formulaCode: expected.formulaCode }, ingredients }).length, 6);
  const changed = structuredClone(detail); changed.items[0].required_quantity = 249;
  assert.throws(() => contract.assertLiveFormulaAfterMix({ detail: changed,
    expected: { formulaId: 34, formulaCode: expected.formulaCode }, ingredients }));
});

test('prepared mixture traceability links preserve ingredient quantities and reference the full output container', () => {
  const ingredients = [
    { materialId: 1923, quantity: 250 }, { materialId: 1924, quantity: 75 },
    { materialId: 1925, quantity: 60 }, { materialId: 1926, quantity: 50 },
    { materialId: 1927, quantity: 40 }, { materialId: 1928, quantity: 25 },
  ];
  const children = Object.fromEntries(ingredients.map((row, index) => [row.materialId, `ALM-${index + 1}-SN1`]));
  const trace = { traceability_links: { parents: ingredients.map(row => ({ qrId: children[row.materialId],
    link_type: 'PREPARACION_FORMULA', quantity: `${row.quantity.toFixed(3)} KG`, quantity_used: row.quantity,
    quantity_generated: 500, scrap_quantity: 0, unit: 'KG' })) } };
  const result = contract.assertPreparedMixGenealogy({ trace, children, ingredients, outputKg: 500 });
  assert.equal(result.inputKg, 500);
  assert.equal(result.generatedOutputKg, 500);
  assert.equal(result.generatedOutputReferences, 6);
  const changed = structuredClone(trace); changed.traceability_links.parents[0].quantity_generated = 499;
  assert.throws(() => contract.assertPreparedMixGenealogy({ trace: changed, children, ingredients, outputKg: 500 }));
});

test('immutable journal hash and sidecar are fixed before any continuation', () => {
  assert.match(contract.V3_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.match(contract.V2_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.throws(() => contract.verifyV3Journal({ raw: Buffer.from('changed'), sidecar: contract.V3_JOURNAL_SHA256, expected }));
  assert.throws(() => contract.verifyV3Journal({ raw: Buffer.from('changed'), sidecar: 'bad', expected }));
});
