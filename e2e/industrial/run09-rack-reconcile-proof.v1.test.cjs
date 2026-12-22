'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertNotPersisted, assertEntries, sealDocument, verifyNegativeSeal, REVIEWED_SHA256, assertRackJournal } = require('./run09-rack-reconcile-proof.v1.cjs');
const binding = { extruderId: 4, queueId: 8, mixtureQr: 'MIX', shiftSessionId: 7, ptiProductId: 9, namespace: 'TEST_ONLY:RUN09' };
const prior = { racks: [{ id: 1, qrCode: 'EXT-1' }, { id: 2, qrCode: 'EXT-2' }] };
function state() { return { entries: [], balance: { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250 },
  queues: [{ machine: { id: 4 }, active: { id: 8, status: 'ACTIVA', consumption_order_qr_id: 'MIX' } }],
  racks: prior.racks.map(r => ({ id: r.id, qr_code: r.qrCode, current_quantity: 0, custody_shift_session_id: null })),
  scans: prior.racks.map(r => ({ scanned_code: r.qrCode, traceability_events: [] })) }; }
test('only an unchanged negative readback can support a continuation', () => {
  assert.equal(assertNotPersisted(state(), prior, binding), true);
  for (const change of [s => s.entries.push({ id: 1 }), s => { s.balance.remaining_mixture_kg = 249; },
    s => { s.racks[0].current_quantity = 1; }, s => s.scans[0].traceability_events.push({ event_type: 'PRODUCCION_EXTRUSION' }),
    s => { s.queues[0].active.id = 99; }]) {
    const copy = state(); change(copy); assert.throws(() => assertNotPersisted(copy, prior, binding));
  }
});
test('seals reject tampering and unreviewed journals', () => {
  const doc = { format: 'traceflow-run09-rack-negative-reconciliation-v1', status: 'SCAN_NOT_PERSISTED', readOnly: true,
    guards: 60, priorJournalSha256: REVIEWED_SHA256, namespace: binding.namespace };
  const sealed = sealDocument(doc);
  assert.deepEqual(verifyNegativeSeal(sealed, { namespace: binding.namespace }), doc);
  assert.throws(() => verifyNegativeSeal({ ...sealed, namespace: 'other' }, {}));
  assert.throws(() => assertRackJournal('{}\n', binding, 'instance', 'chain'));
  assert.throws(() => assertEntries([], prior.racks, binding));
});
