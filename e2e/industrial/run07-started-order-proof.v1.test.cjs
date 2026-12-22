'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateStartedOrder } = require('./run07-started-order-proof.v1.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
function fixture() {
  const namespace = 'TFQA-CERT-EXT-V2-TEST', actorId = 7, requesterId = 8, areaId = 9, locationId = 10, orderUuid = 'test-order';
  const qrIdentities = Array.from({length:10}, (_,i) => ({ id:i+1, code:`QR-${String(i+1).padStart(2,'0')}`, batchId:1 }));
  const receipts = Array.from({length:6}, (_,i) => ({ materialId:20+i, lotId:30+i, qrCode:qrIdentities[i].code,
    quantity:100+i, unitId:2, folio:receiptFolio(namespace,'RUN-07',i+1) }));
  const unit = { id:2, code:'KG', is_active:true };
  const materials = receipts.map(r => ({ id:r.materialId, base_unit_id:2, is_active:true }));
  const lots = receipts.map((r,i) => ({ id:r.lotId, material_id:r.materialId, qr_id:i+1, location_id:locationId, user_id:actorId,
    folio:r.folio, initial_amount:r.quantity, available_amount:r.quantity, presentation_quantity:r.quantity, presentation_unit:'KG',
    notes:namespace, unit_cost:0, total_cost:0, is_active:true }));
  const inventories = receipts.map((r,i) => ({ id:40+i, material_id:r.materialId, amount:r.quantity }));
  const movements = receipts.map((r,i) => ({ id:50+i, inventory_id:40+i, type:'IN', quantity_change:r.quantity,
    source_reference:r.folio, performed_by:actorId, notes:namespace }));
  const items = receipts.map((r,i) => ({ id:60+i, order_id:70, material_id:r.materialId, lote_id:r.lotId,
    requested_quantity:r.quantity, fulfilled_quantity:0, unit_id:2, child_qr_id:80+i }));
  const codes = qrIdentities.map((q,i) => ({ id:q.id, qr_code:q.code, batch_id:1, status:i<6?'ACTIVE':'UNASSIGNED',
    is_active:true, entity_type:null, entity_id:null, current_area_id:null }));
  const children = receipts.map((r,i) => ({ id:80+i, qr_code:`${r.qrCode}-SN1`, status:'RESERVED_ORDER', is_active:false,
    purpose:'WIP_PROCESS_INPUT', assigned_area_id:areaId, entity_type:null, entity_id:null, current_area_id:null }));
  const events = [...qrIdentities.map(q => ({ id:q.id, qr_code_id:q.id, event_type:'ASSIGNED' })),
    ...receipts.map((r,i) => ({ id:100+i, qr_code_id:i+1, event_type:'RECEPTION', entity_type:'LOTE', entity_id:String(r.lotId),
      performed_by:actorId, notes:namespace }))];
  const orders = [{ id:70, uuid:orderUuid, status:'PREPARANDO', requested_by:requesterId, resolved_by:actorId,
    requesting_area_id:areaId, notes:namespace }];
  return { namespace, actorId, requesterId, areaId, locationId, orderUuid, qrIdentities, receipts, unit, materials, lots,
    inventories, movements, items, codes, children, events, orders, priorEventIds:qrIdentities.map(q => q.id) };
}
test('accepts only unscanned exact started order and intact receipt evidence', () => {
  assert.equal(validateStartedOrder(fixture()).items.length, 6);
  for (const mutate of [x => x.items[0].fulfilled_quantity = 1, x => x.children[0].is_active = true,
    x => x.movements.push({ ...x.movements[0], type:'CONSUMPTION' }), x => x.lots[0].available_amount--,
    x => x.orders.push({ ...x.orders[0] }), x => x.events.push({ id:999, qr_code_id:80, event_type:'CONSUMPTION' }),
    x => x.items[0].child_qr_id = x.items[1].child_qr_id, x => x.priorEventIds.push(999)]) {
    const value = fixture(); mutate(value); assert.throws(() => validateStartedOrder(value), { code:'RUN07_STARTED_ORDER_UNSAFE' });
  }
});
