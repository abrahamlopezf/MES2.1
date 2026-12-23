'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {validateSourceMix}=require('./run07-source-mix-proof.v1.cjs');
function fixture() {
  const namespace='TEST_ONLY', actorId=20, areaId=2, warehouseAreaId=1, extruderId=2, sessionId=4, orderId=3, orderUuid='order';
  const sourceFormula={formulaId:28,ptiProductId:7,color:'BLANCO'}, container={id:37,code:'EXT-000000037'}, targetContainer={id:38,code:'EXT-000000038'};
  const approval={actorUserId:20,approverUserId:21,approverRole:'ADMIN_GENERAL',approvalId:'a'.repeat(36),approvedAt:'2026-12-15T10:00:00Z'};
  const initial=[225,87.5,67.5,50,45,25], used=[125,37.5,30,25,20,12.5];
  const receipts=initial.map((quantity,i)=>({materialId:1905+i,lotId:15+i,quantity,unitId:2,folio:`F${i}`}));
  const sourceItems=used.map((quantity,i)=>({materialId:1905+i,quantity}));
  const childQrs=Object.fromEntries(receipts.map((r,i)=>[r.materialId,`CHILD${i}`]));
  const orders=[{id:orderId,uuid:orderUuid,status:'SURTIDA',requesting_area_id:areaId,notes:namespace}];
  const orderItems=receipts.map((r,i)=>({id:60+i,order_id:orderId,material_id:r.materialId,lote_id:r.lotId,child_qr_id:41+i,
    requested_quantity:r.quantity,fulfilled_quantity:r.quantity,unit_id:2}));
  const preparations=[{id:2,folio:'MIX-EXT-1',formula_id:28,shift_session_id:sessionId,destination_qr_code_id:37,destination_traceable_item_id:19,
    total_quantity:250,remaining_quantity_kg:250,status:'PREPARADA',prepared_by:actorId,notes:namespace,metadata:{temporary_admin_approval:{
      actor_user_id:20,approver_user_id:21,approver_role_code:'ADMIN_GENERAL',approval_id:approval.approvalId,approved_at:approval.approvedAt,
      temporary:true,operation:'EXTRUSION_MIX_PREPARATION'}}}];
  const queues=[{id:3,extruder_id:extruderId,formula_id:28,process_preparation_id:2,shift_session_id:sessionId,
    consumption_order_qr_id:container.code,mixture_balance_initial_kg:250,output_pti_product_id:7,output_pti_color:'BLANCO',status:'EN_ESPERA'}];
  const inputs=receipts.map((r,i)=>({preparation_id:2,material_id:r.materialId,source_qr_code_id:41+i,source_traceable_item_id:8+2*i,
    source_lote_id:r.lotId,quantity:used[i],unit:'KG',balance_before:r.quantity,balance_after:r.quantity-used[i]}));
  const lots=[...receipts.map((r,i)=>({id:r.lotId,material_id:r.materialId,qr_id:31+i,folio:r.folio,initial_amount:r.quantity,available_amount:0,is_active:false})),
    {id:22,material_id:1905,qr_id:37,folio:'MIX-EXT-1',initial_amount:250,available_amount:250,is_active:true}];
  const inventories=receipts.map((r,i)=>({id:70+i,material_id:r.materialId,amount:0}));
  const inventoryMovements=receipts.flatMap((r,i)=>[{inventory_id:70+i,type:'IN',quantity_change:r.quantity,source_reference:r.folio},
    {inventory_id:70+i,type:'CONSUMPTION',quantity_change:-r.quantity,consumption_order_id:orderId,consumption_order_item_id:60+i}]);
  const codes=[...receipts.map((r,i)=>({id:31+i,qr_code:`RAW${i}`})),...receipts.map((r,i)=>({id:41+i,qr_code:`CHILD${i}`,
    purpose:'WIP_PROCESS_INPUT',status:'IN_WIP',is_active:true})),{id:37,qr_code:container.code,status:'EN_USO',purpose:'MIXTURE_CONTAINER',is_active:true},
    {id:38,qr_code:targetContainer.code,status:'UNASSIGNED',is_active:true}];
  const wip=receipts.map((r,i)=>({material_id:r.materialId,lote_id:r.lotId,qr_code_id:41+i,area_id:areaId,amount:r.quantity-used[i]}));
  const traceables=[...receipts.map((r,i)=>({id:50+i,qr_code_id:31+i})),...receipts.map((r,i)=>({id:8+2*i,qr_code_id:41+i,
    item_type:'RAW_MATERIAL_LOT',material_id:r.materialId,current_area_id:areaId,quantity_initial:r.quantity,quantity_current:r.quantity-used[i],
    unit:'KG',status:'DISPONIBLE'})),{id:19,qr_code_id:37,item_type:'PREPARED_MIX',current_area_id:areaId,quantity_initial:250,
    quantity_current:250,unit:'KG',status:'DISPONIBLE',reference_folio:'MIX-EXT-1'}];
  const links=receipts.flatMap((r,i)=>[{parent_qr_code_id:31+i,child_qr_code_id:41+i,link_type:'DIVISION'},
    {parent_qr_code_id:41+i,child_qr_code_id:37,parent_traceable_item_id:8+2*i,child_traceable_item_id:19,link_type:'PREPARACION_FORMULA',
      quantity_used:used[i],quantity_generated:250,scrap_quantity:0,unit:'KG',process_area_id:areaId}]);
  const traceMovements=receipts.flatMap((r,i)=>[{qr_code_id:31+i},{qr_code_id:31+i},{qr_code_id:41+i},
    {qr_code_id:41+i,traceable_item_id:8+2*i,movement_type:'CONSUMO_PROCESO',quantity:used[i],balance_after:r.quantity-used[i],reference_folio:'MIX-EXT-1'}]);
  const events=[{qr_code_id:37,event_type:'ASSIGNED'},
    {qr_code_id:37,event_type:'GENERACION_MEZCLA',entity_type:'ProcessPreparation',entity_id:'2',to_status:'EN_USO'},
    ...receipts.map((r,i)=>({qr_code_id:41+i,event_type:'CONSUMO_MEZCLA',entity_type:'ProcessPreparation',entity_id:'2',performed_by:actorId,
      metadata:{consumed_amount:used[i],remaining:r.quantity-used[i]}}))];
  return {namespace,actorId,areaId,warehouseAreaId,extruderId,sessionId,orderId,orderUuid,sourceFormula,targetFormulaId:29,container,targetContainer,
    queueId:3,approval,receipts,sourceItems,childQrs,orders,orderItems,preparations,queues,inputs,lots,inventories,inventoryMovements,codes,wip,
    traceables,links,traceMovements,events,productions:[]};
}
test('only the exact persisted source MIX and balanced WIP can be recovered',()=>{
  assert.equal(validateSourceMix(fixture()).queueId,3);
  for(const mutate of [x=>x.wip[0].amount--,x=>x.inputs[0].quantity++,x=>x.queues[0].status='ACTIVA',x=>x.links.pop(),
    x=>x.events.push({qr_code_id:37,event_type:'MEZCLA_CARGADA_EXTRUSORA'}),x=>x.preparations[0].metadata.temporary_admin_approval.approver_user_id=20,
    x=>x.inventoryMovements.push({...x.inventoryMovements[0]}),x=>delete x.orderUuid,x=>x.orders[0].requesting_area_id=99,
    x=>x.productions.push({id:99}),x=>x.events.push({qr_code_id:37,event_type:'OTHER'}),
    x=>x.traceMovements.push({qr_code_id:37})]) {
    const value=fixture();mutate(value);assert.throws(()=>validateSourceMix(value),{code:'RUN07_SOURCE_MIX_UNSAFE'});
  }
});

test('cardinality diagnostics identify only the divergent sets',()=>{
  const value=fixture(); value.queues.push({...value.queues[0]}); value.traceMovements.pop();
  assert.throws(()=>validateSourceMix(value),error=>error.code==='RUN07_SOURCE_MIX_UNSAFE' &&
    error.message.includes('queues=2 (expected 1)') && error.message.includes('traceMovements=23 (expected 24)'));
});
