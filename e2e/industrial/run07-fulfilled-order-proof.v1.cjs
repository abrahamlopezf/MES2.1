'use strict';
const { createHash } = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code:'RUN07_FULFILLED_ORDER_UNSAFE' }); }
const eq = (a,b) => Number(a) === Number(b);
const one = (rows, predicate) => { const matches = rows.filter(predicate); check(matches.length === 1, 'Expected exactly one matching record.'); return matches[0]; };
function validateFulfilledOrder({ namespace, receipts, qrIdentities, priorEventIds, actorId, requesterId, areaId, warehouseAreaId,
  locationId, orderUuid, startedProof, childQrs, orders, items, lots, materials, unit, inventories, movements, codes, wip, traceables, links, traceMovements, events }) {
  check(receipts.length === 6 && qrIdentities.length === 10 && orders.length === 1 && items.length === 6 && lots.length === 6 &&
    materials.length === 6 && inventories.length === 6 && movements.length === 12 && codes.length === 16 && wip.length === 6 && traceables.length === 12 && links.length === 6,
  'Unexpected fulfilled-order cardinality.');
  const order = orders[0];
  check(order.uuid === orderUuid && order.status === 'SURTIDA' && eq(order.id, startedProof.orderId) && eq(order.requested_by, requesterId) &&
    eq(order.resolved_by, actorId) && eq(order.requesting_area_id, areaId) && String(order.notes || '').includes(namespace), 'Fulfilled order identity differs.');
  const sortedQr = qrIdentities.slice(0,6).sort((a,b) => a.code.localeCompare(b.code));
  const sortedReceipts = receipts.slice().sort((a,b) => a.materialId-b.materialId);
  const result = {};
  for (const [index,r] of sortedReceipts.entries()) {
    const qr = sortedQr[index], folio = receiptFolio(namespace,'RUN-07',index+1);
    const lot = one(lots, x => eq(x.id,r.lotId) && eq(x.material_id,r.materialId) && eq(x.qr_id,qr.id));
    const material = one(materials, x => eq(x.id,r.materialId));
    const inventory = one(inventories, x => eq(x.material_id,r.materialId));
    const item = one(items, x => eq(x.material_id,r.materialId) && eq(x.lote_id,r.lotId) && eq(x.order_id,order.id));
    const historical = one(startedProof.items, x => eq(x.itemId,item.id) && eq(x.childQrId,item.child_qr_id));
    const source = one(codes, x => eq(x.id,qr.id) && x.qr_code === qr.code && eq(x.batch_id,qr.batchId));
    const child = one(codes, x => eq(x.id,item.child_qr_id));
    const balance = one(wip, x => eq(x.material_id,r.materialId) && eq(x.lote_id,r.lotId) && eq(x.qr_code_id,child.id) && eq(x.area_id,areaId));
    const parentTrace = one(traceables, x => eq(x.qr_code_id,qr.id));
    const childTrace = one(traceables, x => eq(x.qr_code_id,child.id));
    const link = one(links, x => eq(x.parent_qr_code_id,qr.id) && eq(x.child_qr_code_id,child.id) &&
      eq(x.parent_traceable_item_id,parentTrace.id) && eq(x.child_traceable_item_id,childTrace.id));
    check(r.folio === folio && r.qrCode === qr.code && eq(historical.materialId,r.materialId) && eq(historical.lotId,r.lotId) &&
      eq(material.base_unit_id,unit.id) && unit.code === 'KG' && unit.is_active === true && eq(r.unitId,unit.id) &&
      lot.folio === folio && lot.is_active === false && eq(lot.initial_amount,r.quantity) && eq(lot.available_amount,0) &&
      eq(lot.location_id,locationId) && eq(lot.user_id,actorId) && lot.presentation_unit === 'KG' && eq(lot.presentation_quantity,r.quantity) &&
      String(lot.notes || '').includes(namespace) && eq(inventory.amount,0), 'Receipt balance or unit differs.');
    check(eq(item.requested_quantity,r.quantity) && eq(item.fulfilled_quantity,r.quantity) && eq(item.unit_id,unit.id) &&
      source.status === 'ACTIVE' && source.is_active === true && source.purpose === 'general' && source.entity_type == null &&
      source.entity_id == null && source.current_area_id == null && child.status === 'IN_WIP' && child.is_active === true &&
      child.purpose === 'WIP_PROCESS_INPUT' && eq(child.assigned_area_id,areaId) && child.current_area_id == null &&
      child.entity_type == null && child.entity_id == null && child.qr_code === childQrs[r.materialId] &&
      child.qr_code.startsWith(`${qr.code}-SN`) && eq(balance.amount,r.quantity), 'Fulfilled item or WIP differs.');
    const incoming = one(movements, x => eq(x.inventory_id,inventory.id) && x.type === 'IN');
    const outgoing = one(movements, x => eq(x.inventory_id,inventory.id) && x.type === 'CONSUMPTION' && eq(x.consumption_order_id,order.id) && eq(x.consumption_order_item_id,item.id));
    check(eq(incoming.quantity_change,r.quantity) && incoming.source_reference === folio && eq(outgoing.quantity_change,-r.quantity) &&
      eq(outgoing.performed_by,actorId) && eq(outgoing.area_id,areaId), 'Inventory movements differ.');
    check(parentTrace.item_type === 'RAW_MATERIAL_LOT' && parentTrace.status === 'CONSUMIDO' && eq(parentTrace.material_id,r.materialId) &&
      eq(parentTrace.current_area_id,warehouseAreaId) && eq(parentTrace.quantity_initial,r.quantity) && eq(parentTrace.quantity_current,0) &&
      childTrace.item_type === 'RAW_MATERIAL_LOT' && childTrace.status === 'EN_PROCESO' && eq(childTrace.material_id,r.materialId) &&
      eq(childTrace.origin_area_id,warehouseAreaId) && eq(childTrace.current_area_id,areaId) && eq(childTrace.quantity_initial,r.quantity) &&
      eq(childTrace.quantity_current,r.quantity) && childTrace.unit === 'KG' && childTrace.reference_folio === order.order_number &&
      link.link_type === 'DIVISION' && eq(link.quantity_used,r.quantity) && eq(link.quantity_generated,r.quantity) && eq(link.scrap_quantity,0) &&
      link.unit === 'KG' && eq(link.process_area_id,areaId), 'Traceability genealogy differs.');
    const parentMove = one(traceMovements, x => eq(x.qr_code_id,qr.id) && x.movement_type === 'TRANSFERENCIA_AREA');
    const childMove = one(traceMovements, x => eq(x.qr_code_id,child.id) && x.movement_type === 'RECEPCION_AREA');
    const parentReceipt = one(traceMovements, x => eq(x.qr_code_id,qr.id) && x.movement_type === 'RECEPCION_MP');
    check(eq(parentMove.traceable_item_id,parentTrace.id) && eq(parentMove.quantity,r.quantity) && eq(parentMove.balance_after,0) &&
      eq(parentMove.from_area_id,warehouseAreaId) && eq(parentMove.to_area_id,areaId) && eq(childMove.traceable_item_id,childTrace.id) &&
      eq(childMove.quantity,r.quantity) && eq(childMove.balance_after,r.quantity) && eq(childMove.to_area_id,areaId) &&
      eq(parentReceipt.traceable_item_id,parentTrace.id) && eq(parentReceipt.quantity,r.quantity), 'Traceability movements differ.');
    const reception = one(events, x => eq(x.qr_code_id,qr.id) && x.event_type === 'RECEPTION');
    const transfer = one(events, x => eq(x.qr_code_id,child.id) && x.event_type === 'TRANSFERENCIA_AREA');
    check(reception.entity_type === 'LOTE' && String(reception.entity_id) === String(lot.id) && transfer.entity_type === 'LOTE_HIJO' &&
      String(transfer.entity_id) === String(item.id) && transfer.from_status === 'RESERVED_ORDER' && transfer.to_status === 'IN_WIP' &&
      eq(transfer.performed_by,actorId), 'Receipt or transfer event differs.');
    result[r.materialId] = child.qr_code;
  }
  check(traceMovements.length === 18 && events.every(e => ['ASSIGNED','PRINT_PAYLOAD_RESERVED','RECEPTION','TRANSFERENCIA_AREA'].includes(e.event_type)) &&
    events.filter(e => e.event_type === 'RECEPTION').length === 6 && events.filter(e => e.event_type === 'TRANSFERENCIA_AREA').length === 6 &&
    Array.isArray(priorEventIds) && priorEventIds.every(id => events.some(e => eq(e.id,id))) &&
    qrIdentities.slice(6).every(q => codes.some(c => eq(c.id,q.id) && c.qr_code === q.code && c.status === 'UNASSIGNED' && c.is_active === true)),
  'Unexpected traceability activity or unused QR changed.');
  check(qrIdentities.every(q => {
    const history = events.filter(e => eq(e.qr_code_id,q.id));
    return history.filter(e => e.event_type === 'ASSIGNED').length === 1 &&
      history.filter(e => e.event_type === 'PRINT_PAYLOAD_RESERVED').length <= 1;
  }), 'QR issuance history is duplicated.');
  return { orderId:Number(order.id), uuid:order.uuid, childQrs:result };
}
async function proveFulfilledOrder(input) {
  const env = readIndustrialQaEnv(), config = admin.connectionConfig(env);
  check(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host && Number(config.port) === TARGET_IDENTITY.port &&
    config.user === TARGET_IDENTITY.owner && config.ssl === false, 'Recovery configuration differs.');
  const client = await admin.openTargetConnection(env); let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    const query = async (sql, args) => (await client.query(sql,args)).rows;
    const identity = (await query(`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`))[0];
    check(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner && identity.owner === TARGET_IDENTITY.owner &&
      identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port && identity.marker === TARGET_IDENTITY.marker &&
      identity.instance_id === env.DB_TEST_INSTANCE_ID, 'Recovery target differs.');
    const mats = input.receipts.map(r => Number(r.materialId)), ids = input.qrIdentities.map(q => Number(q.id));
    const orders = await query(`SELECT id, uuid, order_number, status, requested_by, resolved_by, requesting_area_id, notes
      FROM public.consumption_orders WHERE uuid=$1 OR strpos(coalesce(notes,''),$2)>0 ORDER BY id`, [input.orderUuid,input.namespace]);
    const orderId = Number(orders[0]?.id);
    const items = await query(`SELECT id, order_id, material_id, lote_id, requested_quantity, fulfilled_quantity, unit_id, child_qr_id
      FROM public.consumption_order_items WHERE order_id=$1 ORDER BY id`, [orderId]);
    const childIds = items.map(i => Number(i.child_qr_id)), allIds = [...ids,...childIds];
    const materials = await query('SELECT id, base_unit_id, is_active FROM public.materials WHERE id=ANY($1::integer[]) ORDER BY id',[mats]);
    const unit = (await query('SELECT id, code, is_active FROM public.material_units WHERE id=$1',[materials[0]?.base_unit_id]))[0];
    const lots = await query(`SELECT id, material_id, qr_id, location_id, user_id, folio, initial_amount, available_amount,
      presentation_quantity, presentation_unit, notes, is_active FROM public.lotes WHERE material_id=ANY($1::integer[]) OR qr_id=ANY($2::integer[]) OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,[mats,ids,input.namespace]);
    const inventories = await query('SELECT id, material_id, amount FROM public.inventories WHERE material_id=ANY($1::integer[]) ORDER BY id',[mats]);
    const movements = await query(`SELECT id, inventory_id, type, quantity_change, source_reference, performed_by, area_id, consumption_order_id, consumption_order_item_id
      FROM public.inventory_movements WHERE inventory_id=ANY($1::integer[]) OR consumption_order_id=$2 OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,[inventories.map(i=>Number(i.id)),orderId,input.namespace]);
    const codes = await query(`SELECT id, qr_code, batch_id, is_active, status, purpose, assigned_area_id, current_area_id, entity_type, entity_id
      FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const wip = await query('SELECT id, material_id, lote_id, qr_code_id, area_id, amount FROM public.wip_inventories WHERE material_id=ANY($1::integer[]) OR qr_code_id=ANY($2::integer[]) ORDER BY id',[mats,childIds]);
    const traceables = await query(`SELECT id, qr_code_id, item_type, material_id, origin_area_id, current_area_id, quantity_initial, quantity_current,
      unit, status, reference_folio FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const links = await query(`SELECT id, parent_traceable_item_id, child_traceable_item_id, parent_qr_code_id, child_qr_code_id, link_type,
      quantity_used, quantity_generated, scrap_quantity, unit, process_area_id FROM public.traceability_links
      WHERE parent_qr_code_id=ANY($1::integer[]) OR child_qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const traceMovements = await query(`SELECT id, traceable_item_id, qr_code_id, movement_type, from_area_id, to_area_id, quantity, balance_after
      FROM public.traceability_movements WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const events = await query(`SELECT id, qr_code_id, event_type, entity_type, entity_id, from_status, to_status, performed_by
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const result = { instanceId:identity.instance_id, ...validateFulfilledOrder({ ...input, orders, items, lots, materials, unit, inventories,
      movements, codes, wip, traceables, links, traceMovements, events }) };
    await client.query('COMMIT'); open = false;
    return Object.freeze({ ...result, sha256:createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { await client.end().catch(()=>{}); }
}
module.exports = { validateFulfilledOrder, proveFulfilledOrder };
