'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateQrEvidence } = require('./run07-receipt-recovery-proof.v1.cjs');

test('receipt recovery accepts issuance and one reserved preview only', () => {
  const expected = [{ id: 1, code: 'ALM-000000001', batchId: 2, batchCode: 'BATCH-2' }];
  const rows = [{ id: 1, qr_code: expected[0].code, batch_id: 2, is_active: true, status: 'UNASSIGNED', purpose: 'general', current_area_id: null,
    assigned_area_id: 3, entity_type: null, entity_id: null, used_by: null, used_at: null }];
  const events = [{ qr_code_id: 1, event_type: 'ASSIGNED', entity_type: null, entity_id: null, from_status: null,
    to_status: 'UNASSIGNED', from_area_id: null, to_area_id: 3, batch_code: 'BATCH-2' },
  { qr_code_id: 1, event_type: 'PRINT_PAYLOAD_RESERVED', entity_type: null, entity_id: null, from_status: 'UNASSIGNED',
    to_status: 'UNASSIGNED', from_area_id: 3, to_area_id: 3, event_purpose: 'thermal_qr_label' }];
  assert.doesNotThrow(() => validateQrEvidence(rows, events, expected));
  for (const event_type of ['RECEPTION', 'VALIDATED', 'PRINT_REQUESTED', 'CANCELLED']) {
    assert.throws(() => validateQrEvidence(rows, [...events, { qr_code_id: 1, event_type }], expected),
      { code: 'RUN07_RECEIPT_RECOVERY_UNSAFE' });
  }
  for (const change of [{ status: 'IN_USE' }, { used_by: 4 }, { entity_id: 9 }, { batch_id: 3 }]) {
    assert.throws(() => validateQrEvidence([{ ...rows[0], ...change }], events, expected));
  }
  for (const change of [{ batch_code: 'other' }, { to_area_id: 5 }, { entity_type: 'LOTE' }]) {
    assert.throws(() => validateQrEvidence(rows, [{ ...events[0], ...change }, events[1]], expected));
  }
});
