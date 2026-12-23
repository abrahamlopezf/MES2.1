'use strict';
const { createHash } = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code:'RUN07_SOURCE_MIX_UNSAFE' }); }
const eq=(a,b)=>Number(a)===Number(b);
function one(rows,predicate) { const matches=rows.filter(predicate); check(matches.length===1,'Expected exactly one source MIX record.'); return matches[0]; }
function validateSourceMix({ namespace, receipts, childQrs, sourceItems, sourceFormula, targetFormulaId, container, targetContainer,
  queueId, approval, actorId, areaId, warehouseAreaId, extruderId, sessionId, orderId, orderUuid, orders, orderItems, lots, inventories,
  inventoryMovements, preparations, queues, inputs, codes, wip, traceables, links, traceMovements, events, productions }) {
  const cardinalities={receipts:[receipts,6],sourceItems:[sourceItems,6],orders:[orders,1],orderItems:[orderItems,6],
    inventories:[inventories,6],inventoryMovements:[inventoryMovements,12],preparations:[preparations,1],queues:[queues,1],
    inputs:[inputs,6],wip:[wip,6],traceables:[traceables,13],links:[links,12],traceMovements:[traceMovements,24],codes:[codes,14]};
  const mismatches=Object.entries(cardinalities).filter(([, [rows,expected]])=>!Array.isArray(rows)||rows.length!==expected)
    .map(([name,[rows,expected]])=>`${name}=${Array.isArray(rows)?rows.length:'invalid'} (expected ${expected})`);
  check(!mismatches.length,`Source MIX cardinality differs: ${mismatches.join(', ')}.`);
  check(orders[0].status==='SURTIDA' && eq(orders[0].id,orderId) && orders[0].uuid===orderUuid &&
    eq(orders[0].requesting_area_id,areaId) && String(orders[0].notes||'').includes(namespace), 'Source order identity or status differs.');
  check(Array.isArray(productions) && productions.length===0, 'Source queue already has production entries.');
  const prep=preparations[0], queue=queues[0], meta=prep.metadata?.temporary_admin_approval;
  check(eq(prep.formula_id,sourceFormula.formulaId) && eq(prep.destination_qr_code_id,container.id) && prep.status==='PREPARADA' &&
    eq(prep.total_quantity,250) && eq(prep.remaining_quantity_kg,250) && eq(prep.shift_session_id,sessionId) && eq(prep.prepared_by,actorId) &&
    String(prep.notes||'').includes(namespace) && meta?.temporary===true && meta.operation==='EXTRUSION_MIX_PREPARATION' &&
    eq(meta.actor_user_id,actorId) && eq(meta.approver_user_id,approval.approverUserId) && !eq(meta.approver_user_id,actorId) &&
    meta.approval_id===approval.approvalId && meta.approver_role_code===approval.approverRole && meta.approved_at===approval.approvedAt,
    'Preparation or separate approval differs.');
  check(eq(queue.id,queueId) && eq(queue.extruder_id,extruderId) && eq(queue.formula_id,sourceFormula.formulaId) &&
    eq(queue.process_preparation_id,prep.id) && eq(queue.shift_session_id,sessionId) && queue.consumption_order_qr_id===container.code &&
    queue.status==='EN_ESPERA' && eq(queue.mixture_balance_initial_kg,250) && eq(queue.output_pti_product_id,sourceFormula.ptiProductId) &&
    String(queue.output_pti_color||'').toUpperCase()===String(sourceFormula.color).toUpperCase(), 'Source queue differs.');
  const containerCode=one(codes,c=>eq(c.id,container.id) && c.qr_code===container.code);
  const targetCode=one(codes,c=>eq(c.id,targetContainer.id) && c.qr_code===targetContainer.code);
  check(containerCode.status==='EN_USO' && containerCode.purpose==='MIXTURE_CONTAINER' && containerCode.is_active===true &&
    targetCode.status==='UNASSIGNED' && targetCode.is_active===true, 'Container QR state differs.');
  const mixTrace=one(traceables,t=>eq(t.qr_code_id,container.id));
  check(eq(mixTrace.id,prep.destination_traceable_item_id) && mixTrace.item_type==='PREPARED_MIX' && mixTrace.status==='DISPONIBLE' &&
    eq(mixTrace.current_area_id,areaId) && eq(mixTrace.quantity_initial,250) && eq(mixTrace.quantity_current,250) && mixTrace.unit==='KG' &&
    mixTrace.reference_folio===prep.folio, 'Prepared container trace differs.');
  const mixLot=one(lots,l=>eq(l.qr_id,container.id) && l.folio===prep.folio);
  check(mixLot.is_active===true && eq(mixLot.material_id,receipts[0].materialId) && eq(mixLot.initial_amount,250) &&
    eq(mixLot.available_amount,250), 'Prepared lot differs.');
  const generated=one(events,e=>eq(e.qr_code_id,container.id) && e.event_type==='GENERACION_MEZCLA');
  const containerEvents=events.filter(e=>eq(e.qr_code_id,container.id));
  check(containerEvents.length===2 && containerEvents.filter(e=>e.event_type==='ASSIGNED').length===1 &&
    !traceMovements.some(m=>eq(m.qr_code_id,container.id)) &&
    !events.some(e=>e.entity_type==='ExtruderQueue' && String(e.entity_id)===String(queueId) && e.event_type==='MEZCLA_CARGADA_EXTRUSORA'),
    'Source activation or additional container activity already exists.');
  check(generated.entity_type==='ProcessPreparation' && String(generated.entity_id)===String(prep.id) && generated.to_status==='EN_USO' &&
    !events.some(e=>eq(e.qr_code_id,container.id) && e.event_type==='MEZCLA_CARGADA_EXTRUSORA'), 'Source activation already exists.');
  for (const r of receipts) {
    const item=one(orderItems,i=>eq(i.material_id,r.materialId) && eq(i.lote_id,r.lotId) && eq(i.order_id,orderId));
    const recipe=one(sourceItems,i=>eq(i.materialId,r.materialId));
    const qty=Number(recipe.quantity), after=Number((r.quantity-qty).toFixed(3)), childId=Number(item.child_qr_id);
    const input=one(inputs,i=>eq(i.preparation_id,prep.id) && eq(i.material_id,r.materialId) && eq(i.source_qr_code_id,childId));
    const balance=one(wip,w=>eq(w.material_id,r.materialId) && eq(w.lote_id,r.lotId) && eq(w.qr_code_id,childId) && eq(w.area_id,areaId));
    const child=one(traceables,t=>eq(t.qr_code_id,childId));
    const parent=one(traceables,t=>eq(t.id,input.source_traceable_item_id) && eq(t.qr_code_id,childId));
    const sourceCode=one(codes,c=>eq(c.id,childId) && c.qr_code===childQrs[r.materialId]);
    const inventory=one(inventories,i=>eq(i.material_id,r.materialId));
    const incoming=one(inventoryMovements,m=>eq(m.inventory_id,inventory.id) && m.type==='IN');
    const outgoing=one(inventoryMovements,m=>eq(m.inventory_id,inventory.id) && m.type==='CONSUMPTION' &&
      eq(m.consumption_order_id,orderId) && eq(m.consumption_order_item_id,item.id));
    check(qty>0 && after>=0 && eq(item.fulfilled_quantity,r.quantity) && childQrs[r.materialId] &&
      eq(item.requested_quantity,r.quantity) && eq(item.unit_id,r.unitId) && eq(incoming.quantity_change,r.quantity) && incoming.source_reference===r.folio &&
      eq(outgoing.quantity_change,-r.quantity) && sourceCode.purpose==='WIP_PROCESS_INPUT' && sourceCode.status===(after>0.001?'IN_WIP':'CONSUMED') &&
      sourceCode.is_active===(after>0.001) &&
      eq(input.source_lote_id,r.lotId) && eq(input.quantity,qty) && input.unit==='KG' && eq(input.balance_before,r.quantity) && eq(input.balance_after,after) &&
      eq(balance.amount,after) && eq(child.id,parent.id) && eq(child.quantity_current,after) && eq(child.quantity_initial,r.quantity) &&
      child.item_type==='RAW_MATERIAL_LOT' && eq(child.material_id,r.materialId) && child.unit==='KG' &&
      child.status===(after>0.001?'DISPONIBLE':'CONSUMIDO') && eq(child.current_area_id,areaId), 'WIP debit or trace differs.');
    const link=one(links,l=>eq(l.parent_qr_code_id,childId) && eq(l.child_qr_code_id,container.id) && l.link_type==='PREPARACION_FORMULA');
    check(eq(link.parent_traceable_item_id,child.id) && eq(link.child_traceable_item_id,mixTrace.id) && eq(link.quantity_used,qty) &&
      eq(link.quantity_generated,250) && eq(link.scrap_quantity,0) && link.unit==='KG' && eq(link.process_area_id,areaId), 'Mix genealogy differs.');
    const movement=one(traceMovements,m=>eq(m.qr_code_id,childId) && m.movement_type==='CONSUMO_PROCESO');
    const consumed=one(events,e=>eq(e.qr_code_id,childId) && e.event_type==='CONSUMO_MEZCLA');
    check(eq(movement.traceable_item_id,child.id) && eq(movement.quantity,qty) && eq(movement.balance_after,after) &&
      movement.reference_folio===prep.folio && consumed.entity_type==='ProcessPreparation' && String(consumed.entity_id)===String(prep.id) &&
      eq(consumed.performed_by,actorId) && eq(consumed.metadata?.consumed_amount,qty) && eq(consumed.metadata?.remaining,after),
    'Mix consumption trace differs.');
  }
  check(eq(sourceItems.reduce((sum,i)=>sum+Number(i.quantity),0),250) && links.filter(l=>l.link_type==='PREPARACION_FORMULA').length===6 &&
    events.filter(e=>e.event_type==='CONSUMO_MEZCLA').length===6, 'Unexpected additional MIX activity.');
  return { queueId:Number(queue.id), preparationId:Number(prep.id), containerQr:container.code, formulaId:Number(sourceFormula.formulaId),
    mixLotId:Number(mixLot.id), mixLotMaterialId:Number(mixLot.material_id), mixLotFolio:mixLot.folio, mixQrId:Number(mixLot.qr_id),
    status:queue.status, remainingKg:250, approval };
}
async function proveSourceMix(input) {
  const env=readIndustrialQaEnv(), config=admin.connectionConfig(env);
  check(config.database===TARGET_IDENTITY.database && config.host===TARGET_IDENTITY.host && Number(config.port)===TARGET_IDENTITY.port &&
    config.user===TARGET_IDENTITY.owner && config.ssl===false,'Recovery configuration differs.');
  const client=await admin.openTargetConnection(env); let open=false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open=true;
    const query=async(sql,args)=>(await client.query(sql,args)).rows;
    const identity=(await query(`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`))[0];
    check(identity?.database===TARGET_IDENTITY.database && identity.role===TARGET_IDENTITY.owner && identity.owner===TARGET_IDENTITY.owner &&
      identity.host===TARGET_IDENTITY.host && Number(identity.port)===TARGET_IDENTITY.port && identity.marker===TARGET_IDENTITY.marker &&
      identity.instance_id===env.DB_TEST_INSTANCE_ID,'Recovery target differs.');
    const mats=input.receipts.map(r=>Number(r.materialId)), lotIds=input.receipts.map(r=>Number(r.lotId));
    const orders=await query(`SELECT id, uuid, status, notes, requesting_area_id FROM public.consumption_orders
      WHERE id=$1 OR strpos(coalesce(notes,''),$2)>0 ORDER BY id`,[input.orderId,input.namespace]);
    const orderItems=await query(`SELECT id, order_id, material_id, lote_id, requested_quantity, fulfilled_quantity, unit_id, child_qr_id
      FROM public.consumption_order_items WHERE order_id=$1 ORDER BY id`,[input.orderId]);
    const childIds=orderItems.map(i=>Number(i.child_qr_id));
    const preparations=await query(`SELECT id, folio, formula_id, shift_session_id, destination_qr_code_id, destination_traceable_item_id,
      total_quantity, remaining_quantity_kg, status, prepared_by, notes, metadata FROM public.process_preparations
      WHERE formula_id=ANY($1::integer[]) OR destination_qr_code_id=ANY($2::integer[]) OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,
      [[Number(input.sourceFormula.formulaId),Number(input.targetFormulaId)],[Number(input.container.id),Number(input.targetContainer.id)],input.namespace]);
    const prepId=Number(preparations[0]?.id);
    const queues=await query(`SELECT id, extruder_id, formula_id, process_preparation_id, shift_session_id, consumption_order_qr_id,
      mixture_balance_initial_kg, output_pti_product_id, output_pti_color, status FROM public.extruder_queues
      WHERE id=$1 OR formula_id=ANY($2::integer[]) OR consumption_order_qr_id=ANY($3::text[]) OR strpos(coalesce(notes,''),$4)>0
      OR (extruder_id=$5 AND status IN ('ACTIVA','EN_ESPERA','PAUSADA')) ORDER BY id`,
      [input.queueId,[Number(input.sourceFormula.formulaId),Number(input.targetFormulaId)],[input.container.code,input.targetContainer.code],input.namespace,input.extruderId]);
    const inputs=await query(`SELECT id, preparation_id, source_traceable_item_id, source_qr_code_id, source_lote_id, material_id,
      quantity, unit, balance_before, balance_after FROM public.process_preparation_inputs WHERE preparation_id=$1 OR
      source_qr_code_id=ANY($2::integer[]) OR source_lote_id=ANY($3::integer[]) ORDER BY id`,[prepId,childIds,lotIds]);
    const lots=await query(`SELECT id, material_id, qr_id, folio, initial_amount, available_amount, is_active FROM public.lotes
      WHERE id=ANY($1::integer[]) OR qr_id=ANY($2::integer[]) OR folio=$3 ORDER BY id`,
      [lotIds,[Number(input.container.id),Number(input.targetContainer.id)],preparations[0]?.folio]);
    const rawIds=lots.filter(l=>lotIds.includes(Number(l.id))).map(l=>Number(l.qr_id));
    const allIds=[...rawIds,...childIds,Number(input.container.id),Number(input.targetContainer.id)];
    const codes=await query('SELECT id, qr_code, status, purpose, is_active, assigned_area_id, current_area_id, entity_type, entity_id FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id',[allIds]);
    const wip=await query('SELECT id, material_id, lote_id, qr_code_id, area_id, amount FROM public.wip_inventories WHERE material_id=ANY($1::integer[]) OR qr_code_id=ANY($2::integer[]) ORDER BY id',[mats,childIds]);
    const traceables=await query(`SELECT id, qr_code_id, item_type, material_id, current_area_id, quantity_initial, quantity_current, unit, status, reference_folio
      FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const links=await query(`SELECT id, parent_traceable_item_id, child_traceable_item_id, parent_qr_code_id, child_qr_code_id,
      link_type, quantity_used, quantity_generated, scrap_quantity, unit, process_area_id FROM public.traceability_links
      WHERE parent_qr_code_id=ANY($1::integer[]) OR child_qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const traceMovements=await query(`SELECT id, traceable_item_id, qr_code_id, movement_type, quantity, balance_after, reference_folio
      FROM public.traceability_movements WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const events=await query(`SELECT id, qr_code_id, event_type, entity_type, entity_id, to_status, performed_by, metadata
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const inventories=await query('SELECT id, material_id, amount FROM public.inventories WHERE material_id=ANY($1::integer[]) ORDER BY id',[mats]);
    const inventoryMovements=await query(`SELECT id, inventory_id, type, quantity_change, source_reference, consumption_order_id, consumption_order_item_id
      FROM public.inventory_movements WHERE inventory_id=ANY($1::integer[]) OR consumption_order_id=$2 ORDER BY id`,[inventories.map(i=>Number(i.id)),input.orderId]);
    const productions=await query('SELECT id, queue_id FROM public.extrusion_production_entries WHERE queue_id=$1 ORDER BY id',[input.queueId]);
    check(inventories.length===6 && inventories.every(i=>eq(i.amount,0)) && lots.length===7 &&
      input.receipts.every(r=>lots.some(l=>eq(l.id,r.lotId) && eq(l.material_id,r.materialId) && eq(l.initial_amount,r.quantity) &&
        eq(l.available_amount,0) && l.is_active===false)), 'Historical warehouse receipts changed.');
    const result={instanceId:identity.instance_id,...validateSourceMix({...input,orders,orderItems,lots,inventories,inventoryMovements,preparations,queues,inputs,codes,wip,traceables,links,traceMovements,events,productions})};
    await client.query('COMMIT'); open=false;
    return Object.freeze({...result,sha256:createHash('sha256').update(JSON.stringify(result)).digest('hex')});
  } catch(error) { if(open) await client.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { await client.end().catch(()=>{}); }
}
module.exports={validateSourceMix,proveSourceMix};
