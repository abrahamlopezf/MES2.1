'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('./run09-rack-change-contract.v1.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const key = 'a1234567-1234-4123-8123-123456789abc';
const namespace = `TEST_ONLY:TF-RUN-09-${key}`;
const evidence = { namespace, testOnly: true, transport: 'APPROVED_UI', operation: 'EXTRUSION_MIX', queueId: 10, mixtureQr: 'EXT-000000010' };
const b = { format: 'traceflow-run09-rack-v1', status: 'SOURCE_READBACK_VERIFIED', testOnly: true, executionKey: key,
  namespace, target: { ...TARGET_IDENTITY, instanceId: key }, queueId: 10, mixtureQr: evidence.mixtureQr, shiftSessionId: 11,
  extruderId: 2, ptiProductId: 12, ptiCode: 'PTI-TEST', color: 'AZUL', batchId: 13,
  tokens: [{ id: 14, code: 'EXT-000000014' }, { id: 15, code: 'EXT-000000015' }], sourceEvidenceSha256: c.hash(evidence) };
const live = { queues: [{ machine: { id: 2 }, active: { id: 10, status: 'ACTIVA', consumption_order_qr_id: b.mixtureQr,
  shift_session_id: 11, output_pti_product_id: 12, container_remaining_quantity_kg: 250, notes: `[TEST_ONLY ${namespace}]` } }],
  ptis: [{ id: 12, is_active: true, net_unit_weight_kg: 0.9, code: 'PTI-TEST', color: 'AZUL' }],
  batch: { id: 13, assigned_area: { code: 'EXTRUSION' }, notes: `[${namespace}] TEST_ONLY` },
  tokens: b.tokens.map((t) => ({ id: t.id, qr_code: t.code, batch_id: 13, is_active: true, status: 'UNASSIGNED' })),
  balance: { batch_size_kg: 250, remaining_mixture_kg: 250, good_output_kg: 0, total_scrap_kg: 0 } };

test('source and active queue, standard, balance, and virgin QRs must match', () => {
  c.verifySource({ binding: b, evidence, expectedInstanceId: key });
  c.verifyLive(b, live);
  assert.throws(() => c.verifySource({ binding: b, evidence: { ...evidence, queueId: 9 }, expectedInstanceId: key }), /SOURCE_INVALID/);
  assert.throws(() => c.verifyLive(b, { ...live, ptis: [{ ...live.ptis[0], net_unit_weight_kg: 1 }] }), /PTI_INVALID/);
  assert.throws(() => c.verifyLive(b, { ...live, tokens: [] }), /VIRGIN_QR_INVALID/);
});

test('exact payload and persisted rack genealogy must reconcile', () => {
  const payload = { pti_material_id: 12, extruder_id: 2, quantity: 200, estimated_scrap_weight_kg: 10,
    scrap_category: 'OPERATIVA', scrap_reason: 'DESPERDICIO_OPERATIVO', scrap_color: 'AZUL', notes: `[${namespace}] TEST_ONLY` };
  c.verifyScanPayload(b, payload);
  assert.throws(() => c.verifyScanPayload(b, { ...payload, rack_qr: 'FOREIGN' }), /SCAN_PAYLOAD_INVALID/);
  const result = { balance: { batch_size_kg: 250, good_output_kg: 180, total_scrap_kg: 10, remaining_mixture_kg: 60 },
    racks: b.tokens.map((t, i) => ({ id: i + 1, qr_code: t.code, current_quantity: 100, current_pti_product_id: 12 })),
    entries: [1, 2].map((id) => ({ rack_id: id, pieces: 100, net_weight_kg: 90 })),
    scans: b.tokens.map((t) => ({ scanned_code: t.code, traceability_events: [{ event_type: 'PRODUCCION_EXTRUSION', metadata: { mixture_qr: b.mixtureQr } }] })) };
  c.verifyResult(b, result);
  assert.throws(() => c.verifyResult(b, { ...result, scans: [] }), /GENEALOGY_READBACK_INVALID/);
});
