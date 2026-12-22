'use strict';
const {createHash}=require('node:crypto');
const {TARGET_IDENTITY,readIndustrialQaEnv}=require('./industrial-target-preflight.cjs');
const admin=require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const eq=(a,b)=>Number(a)===Number(b);
function check(ok,msg) { if (!ok) throw Object.assign(new Error(`Prepared pair: ${msg}`),{code:'RUN07_PAIR_UNSAFE'}); }
function one(rows,predicate,label) { const matches=rows.filter(predicate); check(matches.length===1,`${label} count differs`); return matches[0]; }

function validateVirginRackCodes({rackCodes,rackEvents,rackTraces,rackLinks,rackMovements,rackLots,rackBatchId,areaId}) {
  check(rackCodes.length===2 && rackCodes.every(q=>q.status==='UNASSIGNED' && q.is_active===true && q.purpose==='general' &&
    q.entity_type==null && q.entity_id==null && q.current_area_id==null && q.used_by==null && q.used_at==null &&
    eq(q.assigned_area_id,areaId) && eq(q.batch_id,rackBatchId)), 'rack QR state differs');
  check(rackEvents.length===2 && rackCodes.every(q=>rackEvents.filter(e=>eq(e.qr_code_id,q.id) && e.event_type==='ASSIGNED' &&
    e.to_status==='UNASSIGNED' && e.entity_type==null && e.entity_id==null).length===1) &&
    rackTraces.length===0 && rackLinks.length===0 && rackMovements.length===0 && rackLots.length===0,
    'rack QR already has activity');
  return true;
}

function validateRecoveredRack({rackCodes,rackEvents,rackTraces,rackLinks,rackMovements,rackLots,racks,rackBatchId,areaId,actorId,recoveredRack}) {
  check(recoveredRack && rackCodes.length===2 && racks.length===1,'recovered rack cardinality differs');
  const first=one(rackCodes,q=>q.qr_code===recoveredRack.qrCode,'recovered QR');
  const second=one(rackCodes,q=>q.qr_code!==recoveredRack.qrCode,'remaining QR');
  check(rackCodes.every(q=>q.is_active===true && eq(q.assigned_area_id,areaId) && eq(q.batch_id,rackBatchId) &&
    q.entity_type==null && q.entity_id==null && q.current_area_id==null && q.used_by==null && q.used_at==null) &&
    first.status==='IN_USE' && first.purpose==='PTI_RACK' && second.status==='UNASSIGNED' && second.purpose==='general',
    'recovered QR state differs');
  const rack=racks[0];
  check(eq(rack.id,recoveredRack.id) && rack.qr_code===first.qr_code && rack.rack_code===recoveredRack.rackCode &&
    rack.status==='VACIO' && eq(rack.max_capacity,100) && eq(rack.current_quantity,0) && rack.container_type==='RACK' &&
    rack.current_pti_product_id==null && rack.current_pti_type_id==null && rack.custody_shift_session_id==null &&
    rack.unit_weight_kg==null && eq(rack.unit_price,0),'recovered rack differs');
  check(rackEvents.length===3 && rackCodes.every(q=>rackEvents.filter(e=>eq(e.qr_code_id,q.id) && e.event_type==='ASSIGNED' &&
    e.to_status==='UNASSIGNED' && e.entity_type==null && e.entity_id==null).length===1),'rack assignment history differs');
  const assigned=one(rackEvents,e=>eq(e.qr_code_id,first.id) && e.event_type==='ASIGNACION_QR_RACK_PTI','rack binding event');
  check(assigned.entity_type==='PtiRack' && String(assigned.entity_id)===String(rack.id) && assigned.to_status==='IN_USE' &&
    eq(assigned.performed_by,actorId) && assigned.metadata?.rack_code===rack.rack_code && assigned.metadata?.qr_code===first.qr_code &&
    rackTraces.length===0 && rackLinks.length===0 && rackMovements.length===0 && rackLots.length===0,'rack binding or subsequent activity differs');
  return true;
}

function validatePersistedIngress(input) {
  const {persistedIngress:expected,rackCodes,rackEvents,rackTraces,rackLinks,rackMovements,rackLots,racks,productions,scrap,
    sourceProof,container,sourceFormula,preparations,traceables,actorId,areaId,extruderId,sessionId,rackBatchId,namespace}=input;
  check(expected && expected.racks?.length===2 && rackCodes.length===2 && racks.length===2 && productions.length===2 && scrap.length===1 &&
    rackTraces.length===2 && rackLinks.length===2 && rackMovements.length===2 && rackLots.length===0 && rackEvents.length===6,
    'persisted ingress cardinality differs');
  const prep=one(preparations,p=>eq(p.id,sourceProof.preparationId),'source preparation');
  const sourceTrace=one(traceables,t=>eq(t.id,prep.destination_traceable_item_id) && eq(t.qr_code_id,container.id),'source trace');
  const sorted=productions.slice().sort((a,b)=>Number(b.mixture_balance_before_kg)-Number(a.mixture_balance_before_kg));
  const proofs=[];
  for (const [index,entry] of sorted.entries()) {
    const rack=one(racks,r=>eq(r.id,entry.rack_id),'production rack');
    const recorded=one(expected.racks,r=>eq(r.id,rack.id) && r.qrCode===rack.qr_code && r.rackCode===rack.rack_code,'journal rack');
    const qr=one(rackCodes,q=>q.qr_code===recorded.qrCode,'rack QR');
    const trace=one(rackTraces,t=>eq(t.qr_code_id,qr.id),'rack trace');
    const link=one(rackLinks,l=>eq(l.parent_qr_code_id,container.id) && eq(l.child_qr_code_id,qr.id) && l.link_type==='TRANSFORMACION','transformation');
    const move=one(rackMovements,m=>eq(m.qr_code_id,qr.id) && m.movement_type==='GENERACION_INTERMEDIA','rack movement');
    const assigned=one(rackEvents,e=>eq(e.qr_code_id,qr.id) && e.event_type==='ASIGNACION_QR_RACK_PTI','rack assignment');
    const event=one(rackEvents,e=>eq(e.qr_code_id,qr.id) && e.event_type==='PRODUCCION_EXTRUSION','production event');
    one(rackEvents,e=>eq(e.qr_code_id,qr.id) && e.event_type==='ASSIGNED','initial assignment');
    check(qr.status==='IN_USE' && qr.purpose==='PTI_RACK' && qr.is_active===true && eq(qr.batch_id,rackBatchId) &&
      eq(qr.assigned_area_id,areaId) && qr.entity_type==null && qr.entity_id==null && qr.current_area_id==null &&
      rack.status==='LLENO' && eq(rack.max_capacity,100) && eq(rack.current_quantity,100) && eq(rack.current_pti_product_id,sourceFormula.ptiProductId) &&
      eq(rack.custody_shift_session_id,sessionId) && eq(rack.unit_weight_kg,0.9),'rack custody differs');
    check(assigned.entity_type==='PtiRack' && String(assigned.entity_id)===String(rack.id) && assigned.to_status==='IN_USE' &&
      assigned.metadata?.rack_code===rack.rack_code && assigned.metadata?.qr_code===qr.qr_code &&
      entry.mixture_qr===container.code && eq(entry.queue_id,sourceProof.queueId) && eq(entry.process_preparation_id,prep.id) &&
      eq(entry.shift_session_id,sessionId) && eq(entry.extruder_id,extruderId) && eq(entry.pti_product_id,sourceFormula.ptiProductId) &&
      eq(entry.pieces,100) && eq(entry.net_weight_kg,90) && eq(entry.mixture_consumed_kg,95) &&
      eq(entry.mixture_balance_before_kg,index?155:250) && eq(entry.mixture_balance_after_kg,index?60:155) &&
      entry.voided_at==null && eq(entry.recorded_by,actorId) && String(entry.notes||'').includes(namespace),'production entry differs');
    check(trace.item_type==='INTERMEDIATE_PRODUCT' && trace.status==='DISPONIBLE' && eq(trace.quantity_initial,90) && eq(trace.quantity_current,90) &&
      trace.unit==='KG' && trace.reference_folio===prep.folio && eq(trace.current_area_id,areaId) &&
      eq(trace.metadata?.pti_product_id,sourceFormula.ptiProductId) && trace.metadata?.pti_code===sourceFormula.ptiCode &&
      eq(link.parent_traceable_item_id,sourceTrace.id) && eq(link.child_traceable_item_id,trace.id) &&
      eq(link.quantity_used,95) && eq(link.quantity_generated,90) && eq(link.scrap_quantity,5) && link.unit==='KG' &&
      eq(link.process_area_id,areaId) && eq(link.metadata?.production_entry_id,entry.id) &&
      eq(move.traceable_item_id,trace.id) && eq(move.quantity,90) && eq(move.balance_after,90) &&
      eq(move.metadata?.production_entry_id,entry.id) && move.metadata?.mixture_qr===container.code &&
      event.entity_type==='ExtrusionProductionEntry' && String(event.entity_id)===String(entry.id) && event.to_status==='IN_WIP' &&
      eq(event.performed_by,actorId) && event.metadata?.mixture_qr===container.code && eq(event.metadata?.production_entry_id,entry.id) &&
      eq(event.metadata?.pti_product_id,sourceFormula.ptiProductId) && eq(event.metadata?.net_weight_kg,90) &&
      eq(event.metadata?.scrap_weight_kg,5),'rack genealogy differs');
    proofs.push({entryId:Number(entry.id),rackId:Number(rack.id),qrCode:qr.qr_code,traceId:Number(trace.id),linkId:Number(link.id),eventId:Number(event.id)});
  }
  const loss=scrap[0];
  check(eq(loss.source_production_entry_id,sorted[0].id) && loss.from_mixture_qr_id===container.code && loss.to_mixture_qr_id==null &&
    eq(loss.extruder_id,extruderId) && eq(loss.shift_session_id,sessionId) && loss.category==='OPERATIVA' &&
    eq(loss.scrap_weight_kg,10) && eq(loss.estimated_weight_kg,10) && loss.actual_weight_kg==null &&
    loss.mixture_consumption_applied===true && eq(loss.logged_by,actorId) && String(loss.notes||'').includes(namespace), 'scrap differs');
  return {queueId:Number(sourceProof.queueId),preparationId:Number(prep.id),sourceTraceId:Number(sourceTrace.id),
    scrapId:Number(loss.id),goodKg:180,estimatedScrapKg:10,remainingKg:60,racks:proofs,
    productionEntries:sorted.map(e=>({id:Number(e.id),rack_id:Number(e.rack_id),queue_id:Number(e.queue_id),
      pti_product_id:Number(e.pti_product_id),mixture_qr:e.mixture_qr,net_weight_kg:Number(e.net_weight_kg),
      mixture_consumed_kg:Number(e.mixture_consumed_kg)}))};
}

function validatePreparedPair(input) {
  const {receipts,sourceItems,targetItems,sourceFormula,targetFormula,container,targetContainer,sourceProof,targetQueueId,targetApproval,
    namespace,actorId,areaId,extruderId,sessionId,orderId,orderUuid,childQrs,orders,orderItems,lots,inventories,inventoryMovements,
    preparations,queues,inputs,codes,wip,traceables,links,traceMovements,events,productions,scrap,racks}=input;
  const ingress=Boolean(input.persistedIngress);
  const counts={receipts:[receipts,6],sourceItems:[sourceItems,6],targetItems:[targetItems,6],orders:[orders,1],orderItems:[orderItems,6],
    lots:[lots,8],inventories:[inventories,6],inventoryMovements:[inventoryMovements,12],preparations:[preparations,2],queues:[queues,2],
    inputs:[inputs,12],codes:[codes,14],wip:[wip,6],traceables:[traceables,14],links:[links,ingress?20:18],traceMovements:[traceMovements,30],events:[events,41],
    productions:[productions,ingress?2:0],scrap:[scrap,ingress?1:0],racks:[racks,ingress?2:input.recoveredRack ? 1 : 0]};
  const mismatch=Object.entries(counts).filter(([, [rows,n]])=>!Array.isArray(rows)||rows.length!==n)
    .map(([key,[rows,n]])=>`${key}=${Array.isArray(rows)?rows.length:'invalid'}/${n}`);
  check(!mismatch.length,`cardinality ${mismatch.join(', ')}`);
  check(eq(orders[0].id,orderId) && orders[0].uuid===orderUuid && orders[0].status==='SURTIDA' &&
    eq(orders[0].requesting_area_id,areaId) && String(orders[0].notes||'').includes(namespace), 'order identity differs');
  const stages=[{formula:sourceFormula,container,queueId:sourceProof.queueId,approval:sourceProof.approval,items:sourceItems,status:'ACTIVA'},
    {formula:targetFormula,container:targetContainer,queueId:targetQueueId,approval:targetApproval,items:targetItems,status:'EN_ESPERA'}];
  const stageRecords=stages.map(s=>{
    const prep=one(preparations,p=>eq(p.destination_qr_code_id,s.container.id) && eq(p.formula_id,s.formula.formulaId),'preparation');
    const queue=one(queues,q=>eq(q.id,s.queueId) && eq(q.process_preparation_id,prep.id),'queue');
    const qr=one(codes,c=>eq(c.id,s.container.id) && c.qr_code===s.container.code,'container QR');
    const trace=one(traceables,t=>eq(t.id,prep.destination_traceable_item_id) && eq(t.qr_code_id,qr.id),'mix trace');
    const lot=one(lots,l=>eq(l.qr_id,qr.id) && l.folio===prep.folio,'mix lot');
    const m=prep.metadata?.temporary_admin_approval, a=s.approval;
    const consumed=ingress && s.container.id===container.id;
    check(prep.status==='PREPARADA' && eq(prep.total_quantity,250) && eq(prep.remaining_quantity_kg,consumed?60:250) &&
      eq(prep.shift_session_id,sessionId) && eq(prep.prepared_by,actorId) && String(prep.notes||'').includes(namespace) &&
      m?.temporary===true && m.operation==='EXTRUSION_MIX_PREPARATION' && eq(m.actor_user_id,actorId) &&
      eq(m.approver_user_id,a.approverUserId) && !eq(actorId,a.approverUserId) && m.approval_id===a.approvalId &&
      m.approver_role_code===a.approverRole && m.approved_at===a.approvedAt,'preparation approval or balance differs');
    check(eq(queue.extruder_id,extruderId) && eq(queue.formula_id,s.formula.formulaId) && eq(queue.shift_session_id,sessionId) &&
      queue.consumption_order_qr_id===s.container.code && queue.status===s.status && eq(queue.mixture_balance_initial_kg,250) &&
      eq(queue.output_pti_product_id,s.formula.ptiProductId) && String(queue.output_pti_color||'').toUpperCase()===String(s.formula.color).toUpperCase(),
      'queue identity or status differs');
    check(qr.status==='EN_USO' && qr.purpose==='MIXTURE_CONTAINER' && qr.is_active===true && trace.item_type==='PREPARED_MIX' &&
      trace.status===(consumed?'EN_PROCESO':'DISPONIBLE') && eq(trace.current_area_id,areaId) && eq(trace.quantity_initial,250) && eq(trace.quantity_current,consumed?60:250) &&
      trace.unit==='KG' && trace.reference_folio===prep.folio && lot.is_active===true && eq(lot.initial_amount,250) &&
      eq(lot.available_amount,250) && eq(lot.material_id,receipts[0].materialId),'mix container or lot differs');
    const generated=one(events,e=>eq(e.qr_code_id,qr.id) && e.event_type==='GENERACION_MEZCLA','generation');
    one(events,e=>eq(e.qr_code_id,qr.id) && e.event_type==='ASSIGNED','assignment');
    check(generated.entity_type==='ProcessPreparation' && String(generated.entity_id)===String(prep.id) && generated.to_status==='EN_USO' &&
      !traceMovements.some(m=>eq(m.qr_code_id,qr.id)), 'mix generation or movement differs');
    return {...s,prep,queue,trace,lot};
  });
  const [source,target]=stageRecords;
  check(eq(source.lot.id,sourceProof.mixLotId) && source.lot.folio===sourceProof.mixLotFolio && eq(source.lot.qr_id,sourceProof.mixQrId) &&
    eq(source.prep.id,sourceProof.preparationId),'source historical binding differs');
  const activation=one(events,e=>eq(e.qr_code_id,container.id) && e.event_type==='MEZCLA_CARGADA_EXTRUSORA','source activation');
  check(activation.entity_type==='ExtruderQueue' && String(activation.entity_id)===String(source.queue.id) && activation.to_status==='ACTIVA' &&
    eq(activation.performed_by,actorId) && eq(activation.metadata?.queue_id,source.queue.id) && activation.metadata?.source==='ACTIVACION_MANUAL' &&
    !events.some(e=>eq(e.qr_code_id,targetContainer.id) && e.event_type==='MEZCLA_CARGADA_EXTRUSORA'), 'activation evidence differs');
  for (const r of receipts) {
    const item=one(orderItems,i=>eq(i.material_id,r.materialId) && eq(i.lote_id,r.lotId) && eq(i.order_id,orderId),'order item');
    const childId=Number(item.child_qr_id), child=one(traceables,t=>eq(t.qr_code_id,childId),'child trace');
    const childCode=one(codes,c=>eq(c.id,childId) && c.qr_code===childQrs[r.materialId],'child QR');
    const balance=one(wip,w=>eq(w.material_id,r.materialId) && eq(w.lote_id,r.lotId) && eq(w.qr_code_id,childId) && eq(w.area_id,areaId),'WIP');
    const inv=one(inventories,i=>eq(i.material_id,r.materialId),'inventory');
    const incoming=one(inventoryMovements,m=>eq(m.inventory_id,inv.id) && m.type==='IN','receipt movement');
    const outgoing=one(inventoryMovements,m=>eq(m.inventory_id,inv.id) && m.type==='CONSUMPTION' && eq(m.consumption_order_id,orderId) && eq(m.consumption_order_item_id,item.id),'order movement');
    const lot=one(lots,l=>eq(l.id,r.lotId) && eq(l.material_id,r.materialId),'receipt lot');
    check(eq(item.requested_quantity,r.quantity) && eq(item.fulfilled_quantity,r.quantity) && eq(item.unit_id,r.unitId) &&
      eq(inv.amount,0) && eq(incoming.quantity_change,r.quantity) && incoming.source_reference===r.folio && eq(outgoing.quantity_change,-r.quantity) &&
      lot.folio===r.folio && lot.is_active===false && eq(lot.initial_amount,r.quantity) && eq(lot.available_amount,0) &&
      eq(balance.amount,0) && childCode.status==='CONSUMED' && childCode.is_active===false && childCode.purpose==='WIP_PROCESS_INPUT' &&
      child.item_type==='RAW_MATERIAL_LOT' && eq(child.material_id,r.materialId) && eq(child.current_area_id,areaId) &&
      eq(child.quantity_initial,r.quantity) && eq(child.quantity_current,0) && child.status==='CONSUMIDO' && child.unit==='KG','receipt or WIP differs');
    let before=r.quantity;
    for (const stage of stageRecords) {
      const recipe=one(stage.items,i=>eq(i.materialId,r.materialId),'recipe item'), qty=Number(recipe.quantity), after=Number((before-qty).toFixed(3));
      const debit=one(inputs,i=>eq(i.preparation_id,stage.prep.id) && eq(i.material_id,r.materialId) && eq(i.source_qr_code_id,childId),'mix input');
      const link=one(links,l=>eq(l.parent_qr_code_id,childId) && eq(l.child_qr_code_id,stage.container.id) && l.link_type==='PREPARACION_FORMULA','mix link');
      const move=one(traceMovements,m=>eq(m.qr_code_id,childId) && m.movement_type==='CONSUMO_PROCESO' && m.reference_folio===stage.prep.folio,'mix movement');
      const event=one(events,e=>eq(e.qr_code_id,childId) && e.event_type==='CONSUMO_MEZCLA' && String(e.entity_id)===String(stage.prep.id),'mix consumption');
      check(qty>0 && after>=0 && eq(debit.source_lote_id,r.lotId) && eq(debit.source_traceable_item_id,child.id) && eq(debit.quantity,qty) &&
        debit.unit==='KG' && eq(debit.balance_before,before) && eq(debit.balance_after,after) && eq(link.parent_traceable_item_id,child.id) &&
        eq(link.child_traceable_item_id,stage.trace.id) && eq(link.quantity_used,qty) && eq(link.quantity_generated,250) &&
        eq(link.scrap_quantity,0) && link.unit==='KG' && eq(link.process_area_id,areaId) && eq(move.traceable_item_id,child.id) &&
        eq(move.quantity,qty) && eq(move.balance_after,after) && event.entity_type==='ProcessPreparation' && eq(event.performed_by,actorId) &&
        eq(event.metadata?.consumed_amount,qty) && eq(event.metadata?.remaining,after),'mix debit or genealogy differs');
      before=after;
    }
    check(eq(before,0),'residual WIP is not zero');
  }
  check(stages.every(s=>eq(s.items.reduce((n,i)=>n+Number(i.quantity),0),250)),'recipe mass differs');
  return {sourceQueueId:Number(source.queue.id),sourcePreparationId:Number(source.prep.id),targetQueueId:Number(target.queue.id),
    targetPreparationId:Number(target.prep.id),sourceQr:container.code,targetQr:targetContainer.code,activationEventId:Number(activation.id),
    lots:[source,target].map(s=>({id:Number(s.lot.id),materialId:Number(s.lot.material_id),folio:s.lot.folio,qrId:Number(s.lot.qr_id),qrCode:s.container.code}))};
}

async function provePreparedPair(input) {
  const env=readIndustrialQaEnv(), config=admin.connectionConfig(env);
  check(config.database===TARGET_IDENTITY.database && config.host===TARGET_IDENTITY.host && Number(config.port)===TARGET_IDENTITY.port &&
    config.user===TARGET_IDENTITY.owner && config.ssl===false,'target configuration differs');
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
      identity.instance_id===env.DB_TEST_INSTANCE_ID,'target identity differs');
    const mats=input.receipts.map(r=>Number(r.materialId)), lotIds=input.receipts.map(r=>Number(r.lotId));
    const containerIds=[Number(input.container.id),Number(input.targetContainer.id)];
    const orders=await query(`SELECT id,uuid,status,notes,requesting_area_id FROM public.consumption_orders
      WHERE id=$1 OR strpos(coalesce(notes,''),$2)>0 ORDER BY id`,[input.orderId,input.namespace]);
    const orderItems=await query(`SELECT id,order_id,material_id,lote_id,requested_quantity,fulfilled_quantity,unit_id,child_qr_id
      FROM public.consumption_order_items WHERE order_id=$1 ORDER BY id`,[input.orderId]);
    const childIds=orderItems.map(i=>Number(i.child_qr_id));
    const preparations=await query(`SELECT id,folio,formula_id,shift_session_id,destination_qr_code_id,destination_traceable_item_id,
      total_quantity,remaining_quantity_kg,status,prepared_by,notes,metadata FROM public.process_preparations
      WHERE formula_id=ANY($1::integer[]) OR destination_qr_code_id=ANY($2::integer[]) OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,
      [[Number(input.sourceFormula.formulaId),Number(input.targetFormula.formulaId)],containerIds,input.namespace]);
    const prepIds=preparations.map(p=>Number(p.id));
    const queues=await query(`SELECT id,extruder_id,formula_id,process_preparation_id,shift_session_id,consumption_order_qr_id,
      mixture_balance_initial_kg,output_pti_product_id,output_pti_color,status FROM public.extruder_queues
      WHERE id=ANY($1::integer[]) OR formula_id=ANY($2::integer[]) OR consumption_order_qr_id=ANY($3::text[]) OR
      strpos(coalesce(notes,''),$4)>0 OR (extruder_id=$5 AND status IN ('ACTIVA','EN_ESPERA','PAUSADA')) ORDER BY id`,
      [[Number(input.sourceProof.queueId),Number(input.targetQueueId)],[Number(input.sourceFormula.formulaId),Number(input.targetFormula.formulaId)],
        [input.container.code,input.targetContainer.code],input.namespace,input.extruderId]);
    const inputs=await query(`SELECT id,preparation_id,source_traceable_item_id,source_qr_code_id,source_lote_id,material_id,quantity,unit,balance_before,balance_after
      FROM public.process_preparation_inputs WHERE preparation_id=ANY($1::integer[]) OR source_qr_code_id=ANY($2::integer[]) OR
      source_lote_id=ANY($3::integer[]) ORDER BY id`,[prepIds,childIds,lotIds]);
    const lots=await query(`SELECT id,material_id,qr_id,folio,initial_amount,available_amount,is_active FROM public.lotes
      WHERE id=ANY($1::integer[]) OR qr_id=ANY($2::integer[]) ORDER BY id`,[lotIds,containerIds]);
    const rawIds=lots.filter(l=>lotIds.includes(Number(l.id))).map(l=>Number(l.qr_id)), allIds=[...rawIds,...childIds,...containerIds];
    const codes=await query('SELECT id,qr_code,status,purpose,is_active,assigned_area_id,current_area_id,entity_type,entity_id FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id',[allIds]);
    const wip=await query('SELECT id,material_id,lote_id,qr_code_id,area_id,amount FROM public.wip_inventories WHERE material_id=ANY($1::integer[]) OR qr_code_id=ANY($2::integer[]) ORDER BY id',[mats,childIds]);
    const traceables=await query(`SELECT id,qr_code_id,item_type,material_id,current_area_id,quantity_initial,quantity_current,unit,status,reference_folio
      FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const links=await query(`SELECT id,parent_traceable_item_id,child_traceable_item_id,parent_qr_code_id,child_qr_code_id,
      link_type,quantity_used,quantity_generated,scrap_quantity,unit,process_area_id FROM public.traceability_links
      WHERE parent_qr_code_id=ANY($1::integer[]) OR child_qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const traceMovements=await query(`SELECT id,traceable_item_id,qr_code_id,movement_type,quantity,balance_after,reference_folio
      FROM public.traceability_movements WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const events=await query(`SELECT id,qr_code_id,event_type,entity_type,entity_id,to_status,performed_by,metadata
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[allIds]);
    const inventories=await query('SELECT id,material_id,amount FROM public.inventories WHERE material_id=ANY($1::integer[]) ORDER BY id',[mats]);
    const inventoryMovements=await query(`SELECT id,inventory_id,type,quantity_change,source_reference,consumption_order_id,consumption_order_item_id
      FROM public.inventory_movements WHERE inventory_id=ANY($1::integer[]) OR consumption_order_id=$2 ORDER BY id`,[inventories.map(i=>Number(i.id)),input.orderId]);
    const productions=await query(`SELECT id,shift_session_id,process_preparation_id,queue_id,extruder_id,mixture_qr,rack_id,pti_product_id,
      pieces,net_weight_kg,mixture_consumed_kg,mixture_balance_before_kg,mixture_balance_after_kg,voided_at,recorded_by,notes
      FROM public.extrusion_production_entries WHERE queue_id=ANY($1::integer[]) ORDER BY id`,[[Number(input.sourceProof.queueId),Number(input.targetQueueId)]]);
    const scrap=await query(`SELECT id,extruder_id,shift_session_id,source_production_entry_id,from_mixture_qr_id,to_mixture_qr_id,
      category,scrap_weight_kg,estimated_weight_kg,actual_weight_kg,mixture_consumption_applied,logged_by,notes
      FROM public.extrusion_scrap_logs WHERE from_mixture_qr_id=ANY($1::text[]) OR to_mixture_qr_id=ANY($1::text[]) ORDER BY id`,[[input.container.code,input.targetContainer.code]]);
    const racks=await query(`SELECT id,rack_code,qr_code,status,max_capacity,current_quantity,container_type,current_pti_product_id,
      current_pti_type_id,custody_shift_session_id,unit_weight_kg,unit_price FROM public.pti_racks WHERE qr_code=ANY($1::text[]) ORDER BY id`,[input.rackCodes]);
    const rackCodes=await query(`SELECT id,qr_code,batch_id,status,purpose,is_active,assigned_area_id,current_area_id,entity_type,entity_id,
      used_by,used_at FROM public.qr_codes WHERE qr_code=ANY($1::text[]) ORDER BY id`,[input.rackCodes]);
    const rackIds=rackCodes.map(q=>Number(q.id));
    const rackEvents=await query(`SELECT id,qr_code_id,event_type,to_status,entity_type,entity_id,performed_by,metadata FROM public.traceability_events
      WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`,[rackIds]);
    const rackTraces=await query(`SELECT id,qr_code_id,item_type,current_area_id,quantity_initial,quantity_current,unit,status,reference_folio,metadata
      FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[])`,[rackIds]);
    const rackLinks=await query(`SELECT id,parent_traceable_item_id,child_traceable_item_id,parent_qr_code_id,child_qr_code_id,link_type,
      quantity_used,quantity_generated,scrap_quantity,unit,process_area_id,metadata FROM public.traceability_links
      WHERE parent_qr_code_id=ANY($1::integer[]) OR child_qr_code_id=ANY($1::integer[])`,[rackIds]);
    const rackMovements=await query(`SELECT id,traceable_item_id,qr_code_id,movement_type,quantity,balance_after,metadata
      FROM public.traceability_movements WHERE qr_code_id=ANY($1::integer[])`,[rackIds]);
    const rackLots=await query('SELECT id FROM public.lotes WHERE qr_id=ANY($1::integer[])',[rackIds]);
    const rackEvidence={rackCodes,rackEvents,rackTraces,rackLinks,rackMovements,rackLots,racks,rackBatchId:input.rackBatchId,areaId:input.areaId};
    const ingressProof=input.persistedIngress ? validatePersistedIngress({...input,...rackEvidence,preparations,traceables,productions,scrap}) : null;
    if (!input.persistedIngress && input.recoveredRack) validateRecoveredRack({...rackEvidence,recoveredRack:input.recoveredRack,actorId:input.actorId});
    else if (!input.persistedIngress) validateVirginRackCodes(rackEvidence);
    const result={instanceId:identity.instance_id,...validatePreparedPair({...input,orders,orderItems,lots,inventories,inventoryMovements,
      preparations,queues,inputs,codes,wip,traceables,links,traceMovements,events,productions,scrap,racks})};
    await client.query('COMMIT'); open=false;
    const pair=Object.freeze({...result,sha256:createHash('sha256').update(JSON.stringify(result)).digest('hex')});
    return ingressProof ? {pair,ingressProof} : pair;
  } catch(error) { if(open) await client.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { await client.end().catch(()=>{}); }
}
module.exports={validatePreparedPair,provePreparedPair,validateVirginRackCodes,validateRecoveredRack,validatePersistedIngress};
