'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('./run15-custody-contract.v1.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');

const key = 'a1234567-1234-4123-8123-123456789abc';
const namespace = `TEST_ONLY:TF-RUN-15-${key}`;
const source = { namespace, testOnly: true, transport: 'APPROVED_UI', operation: 'TELARES_FINISH',
  rollId: 10, runId: 20, eventId: 30, qrCode: 'VIAJERO-TEST-1' };
const binding = { format: 'traceflow-run15-custody-v1', status: 'SOURCE_READBACK_VERIFIED', testOnly: true,
  executionKey: key, namespace, target: { ...TARGET_IDENTITY, instanceId: key }, rollId: 10, runId: 20,
  eventId: 30, qrCode: source.qrCode, specificationId: 40, destination: 'LAMINADO', sourceEvidenceSha256: c.digest(source) };
const roll = { id: 10, qr_code: source.qrCode, current_stage: 'TELARES', next_allowed_stage: 'LAMINADO', route: ['TELARES', 'LAMINADO'] };
const options = [{ id: 40, destination_area_code: 'LAMINADO', eligible_rolls: [roll] }];
const scan = { scanned_code: source.qrCode, traceability_events: [{ id: 30, event_type: 'FINALIZED', entity_type: 'VIAJERO_ROLL',
  entity_id: '10', metadata: { run_id: 20 } }], mobile_context: { allowed_actions: [{ key: 'TRANSFER_TO_AREA' }] } };

test('source, eligibility and backend FIFO are bound to the exact fixture', () => {
  assert.equal(c.verifySource({ binding, sourceEvidence: source, expectedInstanceId: key }), binding);
  assert.equal(c.verifyEligibility(binding, { options, orders: [], scan }), roll);
  assert.throws(() => c.verifySource({ binding, sourceEvidence: { ...source, rollId: 11 }, expectedInstanceId: key }), /SOURCE_EVIDENCE_INVALID/);
  assert.throws(() => c.verifyEligibility(binding, { options: [{ ...options[0], eligible_rolls: [{ ...roll, id: 11 }, roll] }], orders: [], scan }), /ROLL_NOT_FIRST_COMPATIBLE/);
  assert.throws(() => c.verifyEligibility(binding, { options, orders: [{ destination_area_code: 'LAMINADO', status: 'REQUESTED' }], scan }), /COMPETING_ORDER_EXISTS/);
  assert.throws(() => c.verifyEligibility(binding, { options, orders: [], scan: { ...scan, traceability_events: [] } }), /TRACEABILITY_PROOF_MISSING/);
});

test('exact UI payload and persisted custody are required', () => {
  c.verifyOrderPayload(binding, { destination_area_code: 'LAMINADO', specification_id: 40, requested_roll_count: 1 });
  c.verifyPickupPayload(binding, { qr_code: source.qrCode });
  assert.throws(() => c.verifyPickupPayload(binding, { qr_code: 'OTHER' }), /PICKUP_PAYLOAD_MISMATCH/);
  const orders = [{ id: 50, order_number: 'CL-50', destination_area_code: 'LAMINADO', target_specification: { id: 40 },
    status: 'PICKED', picked_count: 1, items: [{ status: 'PICKED', roll }] }];
  c.verifyCustodyReadback(binding, 50, orders, { ...scan, traceable_item: { current_area: { code: 'LAMINADO' }, status: 'RECIBIDO' }, movements: [{ movement_type: 'TRANSFERENCIA_AREA',
    to_area: { code: 'LAMINADO' }, reference_folio: 'CL-50' }] });
  assert.throws(() => c.verifyCustodyReadback(binding, 50, orders, scan), /CUSTODY_MOVEMENT_MISSING/);
});

test('automatic rack allocation refuses foreign candidates', () => {
  const fixture = { id: 1, current_quantity: 0, max_capacity: 100, custody_shift_session_id: null };
  const input = { racks: [fixture], fixtureRackIds: [1], ptiProductId: 9, shiftSessionId: 5 };
  assert.equal(assertIsolatedRackAllocation(input), true);
  assert.throws(() => assertIsolatedRackAllocation({ ...input, racks: [fixture, { ...fixture, id: 2 }] }), /non-fixture/);
  assert.throws(() => assertIsolatedRackAllocation({ ...input, racks: [fixture, { id: 2, current_quantity: 5, max_capacity: 100,
    current_pti_product_id: 9, custody_shift_session_id: 5 }] }), /non-fixture/);
  assert.equal(assertIsolatedRackAllocation({ ...input, racks: [fixture, { ...fixture, id: 2, custody_shift_session_id: 6 }] }), true);
});
