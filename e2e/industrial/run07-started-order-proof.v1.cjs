'use strict';
const { createHash } = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
const { matchesReceiptLot } = require('./industrial-receipt-lot-contract.v1.cjs');
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'RUN07_STARTED_ORDER_UNSAFE' });
}
function validateStartedOrder({ namespace, receipts, qrIdentities, priorEventIds, actorId, requesterId, areaId, locationId,
  orderUuid, orders, items, lots, materials, unit, inventories, movements, codes, children, events }) {
  check(receipts.length === 6 && qrIdentities.length === 10 && new Set(receipts.map(r => Number(r.materialId))).size === 6 &&
    orders.length === 1 && orders[0].uuid === orderUuid && orders[0].status === 'PREPARANDO' &&
    Number(orders[0].requested_by) === Number(requesterId) && Number(orders[0].resolved_by) === Number(actorId) &&
    Number(orders[0].requesting_area_id) === Number(areaId) && String(orders[0].notes || '').includes(namespace), 'Exact started order differs.');
  const order = orders[0];
  check(items.length === 6 && lots.length === 6 && materials.length === 6 && inventories.length === 6 && movements.length === 6 &&
    children.length === 6 && codes.length === 10, 'Receipt, order or inventory cardinality differs.');
  const sortedQrs = qrIdentities.slice(0, 6).sort((a,b) => a.code.localeCompare(b.code));
  const sortedReceipts = receipts.slice().sort((a,b) => Number(a.materialId)-Number(b.materialId));
  const result = [];
  for (const [index, r] of sortedReceipts.entries()) {
    const qr = sortedQrs[index], lot = lots.find(l => Number(l.id) === Number(r.lotId));
    const material = materials.find(m => Number(m.id) === Number(r.materialId));
    const item = items.find(i => Number(i.material_id) === Number(r.materialId));
    const inventory = inventories.find(i => Number(i.material_id) === Number(r.materialId));
    const move = movements.filter(m => Number(m.inventory_id) === Number(inventory?.id));
    const child = children.find(c => Number(c.id) === Number(item?.child_qr_id));
    const code = codes.find(c => Number(c.id) === Number(qr.id));
    const folio = receiptFolio(namespace, 'RUN-07', index+1);
    check(r.folio === folio && r.qrCode === qr.code && matchesReceiptLot({ lot, material, unit, quantity: r.quantity }) &&
      lot.folio === folio && Number(lot.qr_id) === Number(qr.id) && Number(lot.location_id) === Number(locationId) &&
      Number(lot.user_id) === Number(actorId) && Number(lot.initial_amount) === r.quantity && String(lot.notes || '').includes(namespace) &&
      Number(lot.unit_cost) === 0 && Number(lot.total_cost) === 0 && Number(inventory?.amount) === r.quantity &&
      move.length === 1 && move[0].type === 'IN' && Number(move[0].quantity_change) === r.quantity && move[0].source_reference === folio &&
      Number(move[0].performed_by) === Number(actorId) && String(move[0].notes || '').includes(namespace), 'Receipt or inventory differs.');
    check(item && Number(item.order_id) === Number(order.id) && Number(item.lote_id) === Number(lot.id) &&
      Number(item.requested_quantity) === r.quantity && Number(item.fulfilled_quantity) === 0 && Number(item.unit_id) === Number(unit.id) &&
      child && child.status === 'RESERVED_ORDER' && child.is_active === false && child.purpose === 'WIP_PROCESS_INPUT' &&
      Number(child.assigned_area_id) === Number(areaId) && child.entity_type == null && child.entity_id == null && child.current_area_id == null &&
      String(child.qr_code).startsWith(`${qr.code}-SN`) && code?.qr_code === qr.code && Number(code.batch_id) === Number(qr.batchId) &&
      code.status === 'ACTIVE' && code.is_active === true && code.entity_type == null && code.entity_id == null && code.current_area_id == null,
    'Order item or reserved child QR differs.');
    const reception = events.filter(e => e.event_type === 'RECEPTION' && Number(e.qr_code_id) === Number(qr.id));
    check(reception.length === 1 && reception[0].entity_type === 'LOTE' && String(reception[0].entity_id) === String(lot.id) &&
      Number(reception[0].performed_by) === Number(actorId) && String(reception[0].notes || '').includes(namespace), 'Receipt event differs.');
    result.push({ materialId: Number(r.materialId), lotId: Number(lot.id), qrCode: qr.code, quantity: r.quantity,
      unitId: Number(unit.id), childQrId: Number(child.id), itemId: Number(item.id), folio });
  }
  const usedIds = new Set(sortedQrs.map(q => Number(q.id)));
  check(qrIdentities.slice(6).every(q => codes.some(c => Number(c.id) === Number(q.id) && c.qr_code === q.code &&
    Number(c.batch_id) === Number(q.batchId) && c.status === 'UNASSIGNED' && c.is_active === true && c.entity_type == null &&
    c.entity_id == null && c.current_area_id == null)), 'Unused container or rack QR changed.');
  check(events.every(e => ['ASSIGNED','PRINT_PAYLOAD_RESERVED','RECEPTION'].includes(e.event_type) &&
    (e.event_type !== 'RECEPTION' || usedIds.has(Number(e.qr_code_id)))) &&
    events.filter(e => e.event_type === 'RECEPTION').length === 6 &&
    children.every(c => !events.some(e => Number(e.qr_code_id) === Number(c.id))), 'Unexpected traceability activity.');
  const eventIds = new Set(events.map(e => Number(e.id)));
  check(Array.isArray(priorEventIds) && priorEventIds.every(id => eventIds.has(Number(id))), 'Historical QR events changed.');
  return { orderId: Number(order.id), uuid: orderUuid, items: result };
}
async function proveStartedOrder(input) {
  const env = readIndustrialQaEnv(), config = admin.connectionConfig(env);
  check(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host && Number(config.port) === TARGET_IDENTITY.port &&
    config.user === TARGET_IDENTITY.owner && config.ssl === false, 'Recovery configuration differs.');
  const client = await admin.openTargetConnection(env); let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    check(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner && identity.owner === TARGET_IDENTITY.owner &&
      identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port && identity.marker === TARGET_IDENTITY.marker &&
      identity.instance_id === env.DB_TEST_INSTANCE_ID, 'Recovery target differs.');
    const mats = input.receipts.map(r => Number(r.materialId)), ids = input.qrIdentities.map(q => Number(q.id));
    const orders = (await client.query(`SELECT id, uuid, status, requested_by, resolved_by, requesting_area_id, notes
      FROM public.consumption_orders WHERE uuid=$1 OR strpos(coalesce(notes,''),$2)>0 ORDER BY id`, [input.orderUuid, input.namespace])).rows;
    const orderId = Number(orders[0]?.id);
    const items = (await client.query(`SELECT id, order_id, material_id, lote_id, requested_quantity, fulfilled_quantity, unit_id, child_qr_id
      FROM public.consumption_order_items WHERE order_id=$1 ORDER BY id`, [orderId])).rows;
    const childIds = items.map(i => Number(i.child_qr_id));
    const materials = (await client.query('SELECT id, base_unit_id, is_active FROM public.materials WHERE id=ANY($1::integer[]) ORDER BY id', [mats])).rows;
    const unit = (await client.query('SELECT id, code, is_active FROM public.material_units WHERE id=$1', [materials[0]?.base_unit_id])).rows[0];
    const lots = (await client.query(`SELECT id, material_id, qr_id, location_id, user_id, folio, initial_amount, available_amount,
      presentation_quantity, presentation_unit, notes, unit_cost, total_cost, is_active FROM public.lotes
      WHERE material_id=ANY($1::integer[]) OR qr_id=ANY($2::integer[]) OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`, [mats, ids, input.namespace])).rows;
    const inventories = (await client.query('SELECT id, material_id, amount FROM public.inventories WHERE material_id=ANY($1::integer[]) ORDER BY id', [mats])).rows;
    const movements = (await client.query(`SELECT id, inventory_id, type, quantity_change, source_reference, performed_by, notes, consumption_order_id
      FROM public.inventory_movements WHERE inventory_id=ANY($1::integer[]) OR consumption_order_id=$2 OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,
    [inventories.map(i => Number(i.id)), orderId, input.namespace])).rows;
    const qrRows = (await client.query(`SELECT id, qr_code, batch_id, is_active, status, purpose, assigned_area_id, current_area_id, entity_type, entity_id
      FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id`, [[...ids, ...childIds]])).rows;
    const codes = qrRows.filter(q => ids.includes(Number(q.id))), children = qrRows.filter(q => childIds.includes(Number(q.id)));
    const events = (await client.query(`SELECT id, qr_code_id, event_type, entity_type, entity_id, performed_by, notes
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`, [[...ids, ...childIds]])).rows;
    const result = { instanceId: identity.instance_id, ...validateStartedOrder({ ...input, orders, items, lots, materials, unit, inventories, movements, codes, children, events }) };
    await client.query('COMMIT'); open = false;
    return Object.freeze({ ...result, sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { await client.end().catch(() => {}); }
}
module.exports = { validateStartedOrder, proveStartedOrder };
