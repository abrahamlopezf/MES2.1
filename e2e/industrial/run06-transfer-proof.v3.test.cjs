'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertTransferPayload, assertTransferGenealogy } = require('./run06-transfer-proof.v3.cjs');
const binding = { namespace: 'TEST_ONLY:RUN06', references: { queueId: 4, preparationId: 8,
  sourceExtruderId: 2, destinationExtruderId: 5, mixtureQr: 'TEST_QR' } };
test('accepts only the exact bound transfer and rejects wrong target or QR', () => {
  const payload = { queue_id: 4, from_extruder_id: 2, to_extruder_id: 5, scanned_mixture_qr: 'TEST_QR', notes: binding.namespace };
  assert.doesNotThrow(() => assertTransferPayload(payload, binding));
  for (const change of [{ queue_id: 3 }, { to_extruder_id: 2 }, { scanned_mixture_qr: 'OTHER' }, { notes: '' }]) {
    assert.throws(() => assertTransferPayload({ ...payload, ...change }, binding));
  }
});
test('genealogy requires exact preparation, type, QR and preserved mass', () => {
  const trace = { scanned_code: 'TEST_QR', traceable_item: { item_type: 'PREPARED_MIX',
    quantity_current: 500, metadata: { preparation_id: 8 } } };
  assert.doesNotThrow(() => assertTransferGenealogy(trace, binding, 500));
  assert.throws(() => assertTransferGenealogy(trace, binding, 499));
  assert.throws(() => assertTransferGenealogy({ ...trace, scanned_code: 'OTHER' }, binding, 500));
  assert.throws(() => assertTransferGenealogy({ ...trace, traceable_item: { ...trace.traceable_item, metadata: { preparation_id: 9 } } }, binding, 500));
});
