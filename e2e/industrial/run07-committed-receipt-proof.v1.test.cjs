'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCommitted } = require('./run07-committed-receipt-proof.v1.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');

function fixture() {
  const namespace = 'TFQA-CERT-EXT-V2-TEST', materialIds = [10,11,12,13,14,15];
  const qrIdentities = Array.from({ length: 10 }, (_, i) => ({ id: i+1, code: `QR-${String(i+1).padStart(2,'0')}`, batchId: i < 6 ? 1 : 2 }));
  const folio = receiptFolio(namespace, 'RUN-07', 1), quantity = 225;
  const events = qrIdentities.map(q => ({ id: q.id, qr_code_id: q.id, event_type: 'ASSIGNED' }));
  return { namespace, materialIds, qrIdentities, quantity, locationId: 4, actorId: 5, priorEventIds: events.map(e => e.id),
    material: { id: 10, base_unit_id: 2 }, unit: { id: 2, code: 'KG', is_active: true },
    lots: [{ id: 15, material_id: 10, qr_id: 1, location_id: 4, user_id: 5, folio, initial_amount: quantity,
      available_amount: quantity, presentation_quantity: quantity, presentation_unit: 'KG', notes: namespace, unit_cost: 0, total_cost: 0, is_active: true }],
    inventories: [{ id: 20, material_id: 10, amount: quantity }],
    movements: [{ id: 21, inventory_id: 20, type: 'IN', quantity_change: quantity, source_reference: folio, performed_by: 5, notes: namespace }],
    codes: qrIdentities.map(q => ({ id: q.id, qr_code: q.code, batch_id: q.batchId, is_active: true, purpose: 'general',
      status: q.id === 1 ? 'ACTIVE' : 'UNASSIGNED', current_area_id: null, entity_type: null, entity_id: null, used_by: null, used_at: null })),
    events: [...events, { id: 30, qr_code_id: 1, event_type: 'RECEPTION', entity_type: 'LOTE', entity_id: '15', performed_by: 5, notes: namespace }] };
}
test('recovers exactly the committed receipt and rejects altered evidence', () => {
  assert.equal(validateCommitted(fixture()).lotId, 15);
  for (const mutate of [x => x.lots.push({ ...x.lots[0], id: 16 }), x => x.movements.push({ ...x.movements[0], id: 22 }),
    x => x.inventories.push({ id: 22, material_id: 11, amount: 1 }), x => x.events.at(-1).entity_id = '16',
    x => x.codes[1].status = 'ACTIVE', x => x.unit.code = 'M', x => x.lots[0].presentation_quantity = 1,
    x => x.events.push({ id: 31, qr_code_id: 2, event_type: 'RECEPTION' }), x => x.priorEventIds.pop()]) {
    const value = fixture(); mutate(value); assert.throws(() => validateCommitted(value), { code: 'RUN07_COMMITTED_RECEIPT_UNSAFE' });
  }
});
