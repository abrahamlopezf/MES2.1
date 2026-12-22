'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {validatePreparedPair,validateVirginRackCodes,validateRecoveredRack,validatePersistedIngress}=require('./run07-prepared-pair-proof.v1.cjs');
function fixture() {
  const namespace='TEST_ONLY',actorId=20,areaId=2,extruderId=2,sessionId=3,orderId=4,orderUuid='uuid';
  const container={id:37,code:'EXT-000000032'},targetContainer={id:38,code:'EXT-000000033'};
  const sourceFormula={formulaId:28,ptiProductId:8,color:'AZUL'},targetFormula={formulaId:29,ptiProductId:9,color:'VERDE'};
  const approval={actorUserId:20,approverUserId:21,approverRole:'ADMIN_GENERAL',approvalId:'a'.repeat(36),approvedAt:'2026-12-15T10:00:00Z'};
  const sourceProof={queueId:3,preparationId:2,mixLotId:21,mixLotFolio:'MIX-EXT-1',mixQrId:37,approval};
  const quantities=[225,87.5,67.5,50,45,25], sourceQty=[125,37.5,30,25,20,12.5], targetQty=[100,50,37.5,25,25,12.5];
  const receipts=quantities.map((quantity,i)=>({materialId:1905+i,lotId:15+i,quantity,unitId:2,folio:`R${i}`}));
  const sourceItems=sourceQty.map((quantity,i)=>({materialId:1905+i,quantity})),targetItems=targetQty.map((quantity,i)=>({materialId:1905+i,quantity}));
  const childQrs=Object.fromEntries(receipts.map((r,i)=>[r.materialId,`CHILD${i}`]));
  const orders=[{id:orderId,uuid:orderUuid,status:'SURTIDA',requesting_area_id:areaId,notes:namespace}];
  const orderItems=receipts.map((r,i)=>({id:60+i,order_id:orderId,material_id:r.materialId,lote_id:r.lotId,child_qr_id:41+i,
    requested_quantity:r.quantity,fulfilled_quantity:r.quantity,unit_id:2}));
  const preparations=[container,targetContainer].map((c,i)=>({id:2+i,folio:`MIX-EXT-${i+1}`,formula_id:28+i,shift_session_id:sessionId,
    destination_qr_code_id:c.id,destination_traceable_item_id:19+i,total_quantity:250,remaining_quantity_kg:250,status:'PREPARADA',
    prepared_by:actorId,notes:namespace,metadata:{temporary_admin_approval:{temporary:true,operation:'EXTRUSION_MIX_PREPARATION',
      actor_user_id:actorId,approver_user_id:21,approver_role_code:approval.approverRole,approval_id:approval.approvalId,approved_at:approval.approvedAt}}}));
  const queues=[container,targetContainer].map((c,i)=>({id:3+i,extruder_id:extruderId,formula_id:28+i,process_preparation_id:2+i,
    shift_session_id:sessionId,consumption_order_qr_id:c.code,mixture_balance_initial_kg:250,output_pti_product_id:8+i,
    output_pti_color:i?'VERDE':'AZUL',status:i?'EN_ESPERA':'ACTIVA'}));
  const lots=[...receipts.map((r,i)=>({id:r.lotId,material_id:r.materialId,qr_id:31+i,folio:r.folio,initial_amount:r.quantity,available_amount:0,is_active:false})),
    ...[container,targetContainer].map((c,i)=>({id:21+i,material_id:1905,qr_id:c.id,folio:`MIX-EXT-${i+1}`,initial_amount:250,available_amount:250,is_active:true}))];
  const inventories=receipts.map((r,i)=>({id:70+i,material_id:r.materialId,amount:0}));
  const inventoryMovements=receipts.flatMap((r,i)=>[{inventory_id:70+i,type:'IN',quantity_change:r.quantity,source_reference:r.folio},
    {inventory_id:70+i,type:'CONSUMPTION',quantity_change:-r.quantity,consumption_order_id:orderId,consumption_order_item_id:60+i}]);
  const codes=[...receipts.map((r,i)=>({id:31+i,qr_code:`RAW${i}`})),...receipts.map((r,i)=>({id:41+i,qr_code:`CHILD${i}`,
    purpose:'WIP_PROCESS_INPUT',status:'CONSUMED',is_active:false})),...[container,targetContainer].map(c=>({id:c.id,qr_code:c.code,
    purpose:'MIXTURE_CONTAINER',status:'EN_USO',is_active:true}))];
  const wip=receipts.map((r,i)=>({material_id:r.materialId,lote_id:r.lotId,qr_code_id:41+i,area_id:areaId,amount:0}));
  const traceables=[...receipts.map((r,i)=>({id:50+i,qr_code_id:31+i})),...receipts.map((r,i)=>({id:8+2*i,qr_code_id:41+i,
    item_type:'RAW_MATERIAL_LOT',material_id:r.materialId,current_area_id:areaId,quantity_initial:r.quantity,quantity_current:0,unit:'KG',status:'CONSUMIDO'})),
    ...[container,targetContainer].map((c,i)=>({id:19+i,qr_code_id:c.id,item_type:'PREPARED_MIX',current_area_id:areaId,
      quantity_initial:250,quantity_current:250,unit:'KG',status:'DISPONIBLE',reference_folio:`MIX-EXT-${i+1}`}))];
  const inputs=[],links=[],traceMovements=[],events=[];
  receipts.forEach((r,i)=>{
    links.push({parent_qr_code_id:31+i,child_qr_code_id:41+i,link_type:'DIVISION'});
    for (let s=0;s<2;s++) {
      const qty=(s?targetQty:sourceQty)[i],before=s?r.quantity-sourceQty[i]:r.quantity,after=before-qty,qr=37+s;
      inputs.push({preparation_id:2+s,source_traceable_item_id:8+2*i,source_qr_code_id:41+i,source_lote_id:r.lotId,
        material_id:r.materialId,quantity:qty,unit:'KG',balance_before:before,balance_after:after});
      links.push({parent_qr_code_id:41+i,child_qr_code_id:qr,link_type:'PREPARACION_FORMULA',parent_traceable_item_id:8+2*i,
        child_traceable_item_id:19+s,quantity_used:qty,quantity_generated:250,scrap_quantity:0,unit:'KG',process_area_id:areaId});
      traceMovements.push({qr_code_id:41+i,traceable_item_id:8+2*i,movement_type:'CONSUMO_PROCESO',quantity:qty,balance_after:after,
        reference_folio:`MIX-EXT-${s+1}`});
      events.push({qr_code_id:41+i,event_type:'CONSUMO_MEZCLA',entity_type:'ProcessPreparation',entity_id:String(2+s),
        performed_by:actorId,metadata:{consumed_amount:qty,remaining:after}});
    }
    for (let j=0;j<3;j++) traceMovements.push({qr_code_id:31+i});
  });
  for (let s=0;s<2;s++) events.push({qr_code_id:37+s,event_type:'ASSIGNED'},
    {qr_code_id:37+s,event_type:'GENERACION_MEZCLA',entity_type:'ProcessPreparation',entity_id:String(2+s),to_status:'EN_USO'});
  events.push({id:99,qr_code_id:37,event_type:'MEZCLA_CARGADA_EXTRUSORA',entity_type:'ExtruderQueue',entity_id:'3',to_status:'ACTIVA',
    performed_by:actorId,metadata:{queue_id:3,source:'ACTIVACION_MANUAL'}});
  while(events.length<41) events.push({qr_code_id:31,event_type:'RECEPTION'});
  return {namespace,actorId,areaId,extruderId,sessionId,orderId,orderUuid,container,targetContainer,sourceFormula,targetFormula,sourceProof,
    targetQueueId:4,targetApproval:approval,receipts,sourceItems,targetItems,childQrs,orders,orderItems,preparations,queues,lots,inventories,
    inventoryMovements,codes,wip,traceables,inputs,links,traceMovements,events,productions:[],scrap:[],racks:[]};
}
test('only the exact active/waiting pair with balanced genealogy and no ingress is recoverable',()=>{
  const proof=validatePreparedPair(fixture()); assert.equal(proof.sourceQueueId,3);assert.equal(proof.targetQueueId,4);
  for(const mutate of [x=>x.queues[0].status='EN_ESPERA',x=>x.inputs[1].quantity++,x=>x.wip[0].amount++,x=>x.links[1].quantity_used++,
    x=>x.productions.push({id:1}),x=>x.racks.push({id:1}),x=>x.scrap.push({id:1}),x=>x.events.find(e=>e.event_type==='MEZCLA_CARGADA_EXTRUSORA').entity_id='4',
    x=>x.lots[6].available_amount=249,x=>x.preparations[1].metadata.temporary_admin_approval.approver_user_id=20]) {
    const x=fixture();mutate(x);assert.throws(()=>validatePreparedPair(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});

test('both rack QRs must be virgin in the exact batch with only their assignment events',()=>{
  function virgin() {
    const rackCodes=[39,40].map(id=>({id,batch_id:3,status:'UNASSIGNED',purpose:'general',is_active:true,assigned_area_id:2,
      current_area_id:null,entity_type:null,entity_id:null,used_by:null,used_at:null}));
    return {rackCodes,rackEvents:rackCodes.map(q=>({qr_code_id:q.id,event_type:'ASSIGNED',to_status:'UNASSIGNED',entity_type:null,entity_id:null})),
      rackTraces:[],rackLinks:[],rackMovements:[],rackLots:[],rackBatchId:3,areaId:2};
  }
  assert.equal(validateVirginRackCodes(virgin()),true);
  for(const mutate of [x=>x.rackCodes[1].status='IN_USE',x=>x.rackCodes[0].entity_id=1,x=>x.rackCodes[1].batch_id=4,
    x=>x.rackEvents[1].event_type='USED',x=>x.rackEvents.push({...x.rackEvents[0]}),x=>x.rackTraces.push({id:1}),
    x=>x.rackLinks.push({id:1}),x=>x.rackMovements.push({id:1}),x=>x.rackLots.push({id:1})]) {
    const x=virgin();mutate(x);assert.throws(()=>validateVirginRackCodes(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});

test('only the exact empty persisted rack and one virgin QR may resume',()=>{
  function fixtureRack() {
    const rackCodes=[39,40].map(id=>({id,qr_code:`EXT-${id}`,batch_id:3,status:'UNASSIGNED',purpose:'general',is_active:true,
      assigned_area_id:2,current_area_id:null,entity_type:null,entity_id:null,used_by:null,used_at:null}));
    Object.assign(rackCodes[0],{status:'IN_USE',purpose:'PTI_RACK'});
    const recoveredRack={id:1,qrCode:'EXT-39',rackCode:'RACK-EXT-39'};
    const racks=[{id:1,qr_code:'EXT-39',rack_code:'RACK-EXT-39',status:'VACIO',max_capacity:100,current_quantity:0,
      container_type:'RACK',current_pti_product_id:null,current_pti_type_id:null,custody_shift_session_id:null,unit_weight_kg:null,unit_price:0}];
    const rackEvents=[...rackCodes.map(q=>({qr_code_id:q.id,event_type:'ASSIGNED',to_status:'UNASSIGNED',entity_type:null,entity_id:null})),
      {qr_code_id:39,event_type:'ASIGNACION_QR_RACK_PTI',to_status:'IN_USE',entity_type:'PtiRack',entity_id:'1',performed_by:20,
        metadata:{rack_code:'RACK-EXT-39',qr_code:'EXT-39'}}];
    return {rackCodes,rackEvents,racks,recoveredRack,rackBatchId:3,areaId:2,actorId:20,rackTraces:[],rackLinks:[],rackMovements:[],rackLots:[]};
  }
  assert.equal(validateRecoveredRack(fixtureRack()),true);
  for(const mutate of [x=>x.racks[0].current_quantity++,x=>x.rackCodes[1].status='IN_USE',x=>x.rackEvents[2].entity_id='2',
    x=>x.rackEvents[2].performed_by=21,x=>x.rackLinks.push({id:1}),x=>x.racks[0].qr_code='EXT-40']) {
    const x=fixtureRack();mutate(x);assert.throws(()=>validateRecoveredRack(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});

test('persisted ingress must bind both racks, production, scrap and transformations without replay',()=>{
  function ingress() {
    const x=fixture(); x.sourceFormula.ptiCode='PTI-A';
    x.persistedIngress={racks:[{id:1,qrCode:'EXT-000000039',rackCode:'RACK-EXT-000000039'},
      {id:2,qrCode:'EXT-000000040',rackCode:'RACK-EXT-000000040'}]};
    x.preparations[0].remaining_quantity_kg=60;
    Object.assign(x.traceables.find(t=>t.id===19),{status:'EN_PROCESO',quantity_current:60});
    x.rackBatchId=3;
    x.rackCodes=[39,40].map(id=>({id,qr_code:`EXT-0000000${id}`,batch_id:3,status:'IN_USE',purpose:'PTI_RACK',is_active:true,
      assigned_area_id:2,current_area_id:null,entity_type:null,entity_id:null}));
    x.racks=x.rackCodes.map((q,i)=>({id:i+1,qr_code:q.qr_code,rack_code:x.persistedIngress.racks[i].rackCode,status:'LLENO',
      max_capacity:100,current_quantity:100,current_pti_product_id:8,custody_shift_session_id:3,unit_weight_kg:0.9}));
    x.productions=[{id:1,rack_id:2,balance:250},{id:2,rack_id:1,balance:155}].map((e,i)=>({...e,queue_id:3,
      process_preparation_id:2,shift_session_id:3,extruder_id:2,pti_product_id:8,mixture_qr:x.container.code,pieces:100,
      net_weight_kg:90,mixture_consumed_kg:95,mixture_balance_before_kg:e.balance,mixture_balance_after_kg:e.balance-95,
      voided_at:null,recorded_by:20,notes:x.namespace}));
    x.scrap=[{id:1,source_production_entry_id:1,from_mixture_qr_id:x.container.code,to_mixture_qr_id:null,extruder_id:2,
      shift_session_id:3,category:'OPERATIVA',scrap_weight_kg:10,estimated_weight_kg:10,actual_weight_kg:null,
      mixture_consumption_applied:true,logged_by:20,notes:x.namespace}];
    x.rackEvents=[];x.rackTraces=[];x.rackLinks=[];x.rackMovements=[];x.rackLots=[];
    x.productions.forEach(e=>{
      const q=x.rackCodes.find(q=>q.qr_code===x.racks.find(r=>r.id===e.rack_id).qr_code);
      const rack=x.racks.find(r=>r.id===e.rack_id),traceId=20+e.id;
      x.rackEvents.push({id:100+q.id,qr_code_id:q.id,event_type:'ASSIGNED'},
        {id:200+q.id,qr_code_id:q.id,event_type:'ASIGNACION_QR_RACK_PTI',entity_type:'PtiRack',entity_id:String(rack.id),
          to_status:'IN_USE',metadata:{rack_code:rack.rack_code,qr_code:q.qr_code}},
        {id:300+q.id,qr_code_id:q.id,event_type:'PRODUCCION_EXTRUSION',entity_type:'ExtrusionProductionEntry',
          entity_id:String(e.id),to_status:'IN_WIP',performed_by:20,
          metadata:{mixture_qr:x.container.code,production_entry_id:e.id,pti_product_id:8,net_weight_kg:90,scrap_weight_kg:5}});
      x.rackTraces.push({id:traceId,qr_code_id:q.id,item_type:'INTERMEDIATE_PRODUCT',status:'DISPONIBLE',quantity_initial:90,
        quantity_current:90,unit:'KG',reference_folio:x.preparations[0].folio,current_area_id:2,metadata:{pti_product_id:8,pti_code:'PTI-A'}});
      const link={id:400+q.id,parent_qr_code_id:37,child_qr_code_id:q.id,link_type:'TRANSFORMACION',parent_traceable_item_id:19,
        child_traceable_item_id:traceId,quantity_used:95,quantity_generated:90,scrap_quantity:5,unit:'KG',process_area_id:2,
        metadata:{production_entry_id:e.id}};
      x.rackLinks.push(link); x.links.push(link);
      x.rackMovements.push({qr_code_id:q.id,traceable_item_id:traceId,movement_type:'GENERACION_INTERMEDIA',quantity:90,
        balance_after:90,metadata:{production_entry_id:e.id,mixture_qr:x.container.code}});
    });
    return x;
  }
  const valid=ingress(); assert.equal(validatePreparedPair(valid).sourceQueueId,3);
  assert.equal(validatePersistedIngress(valid).remainingKg,60);
  for(const mutate of [x=>x.productions[0].mixture_balance_after_kg++,x=>x.rackLinks[0].quantity_used++,
    x=>x.rackCodes[0].batch_id++,x=>x.scrap[0].source_production_entry_id=2,x=>x.rackEvents.pop(),
    x=>x.rackTraces[0].metadata.pti_code='OTHER',x=>x.rackMovements[0].metadata.production_entry_id=999]) {
    const x=ingress();mutate(x);assert.throws(()=>validatePersistedIngress(x),{code:'RUN07_PAIR_UNSAFE'});
  }
});
