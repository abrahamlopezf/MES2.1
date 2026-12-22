'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateFulfilledOrder } = require('./run07-fulfilled-order-proof.v1.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
function fixture() {
  const namespace='TFQA-CERT-EXT-V2-TEST', actorId=7, requesterId=8, areaId=9, warehouseAreaId=1, locationId=10, orderUuid='test-order';
  const qrIdentities=Array.from({length:10},(_,i)=>({id:i+1,code:`QR-${String(i+1).padStart(2,'0')}`,batchId:1}));
  const receipts=Array.from({length:6},(_,i)=>({materialId:20+i,lotId:30+i,qrCode:qrIdentities[i].code,quantity:100+i,unitId:2,folio:receiptFolio(namespace,'RUN-07',i+1)}));
  const unit={id:2,code:'KG',is_active:true};
  const orders=[{id:70,uuid:orderUuid,order_number:'ODC-TEST',status:'SURTIDA',requested_by:requesterId,resolved_by:actorId,requesting_area_id:areaId,notes:namespace}];
  const materials=receipts.map(r=>({id:r.materialId,base_unit_id:2,is_active:true}));
  const lots=receipts.map((r,i)=>({id:r.lotId,material_id:r.materialId,qr_id:i+1,location_id:locationId,user_id:actorId,folio:r.folio,
    initial_amount:r.quantity,available_amount:0,presentation_quantity:r.quantity,presentation_unit:'KG',notes:namespace,is_active:false}));
  const inventories=receipts.map((r,i)=>({id:40+i,material_id:r.materialId,amount:0}));
  const items=receipts.map((r,i)=>({id:60+i,order_id:70,material_id:r.materialId,lote_id:r.lotId,requested_quantity:r.quantity,
    fulfilled_quantity:r.quantity,unit_id:2,child_qr_id:80+i}));
  const movements=receipts.flatMap((r,i)=>[{inventory_id:40+i,type:'IN',quantity_change:r.quantity,source_reference:r.folio},
    {inventory_id:40+i,type:'CONSUMPTION',quantity_change:-r.quantity,performed_by:actorId,area_id:areaId,consumption_order_id:70,consumption_order_item_id:60+i}]);
  const codes=[...qrIdentities.map((q,i)=>({id:q.id,qr_code:q.code,batch_id:1,status:i<6?'ACTIVE':'UNASSIGNED',is_active:true,purpose:'general'})),
    ...receipts.map((r,i)=>({id:80+i,qr_code:`${r.qrCode}-SN1`,status:'IN_WIP',is_active:true,purpose:'WIP_PROCESS_INPUT',assigned_area_id:areaId}))];
  const wip=receipts.map((r,i)=>({material_id:r.materialId,lote_id:r.lotId,qr_code_id:80+i,area_id:areaId,amount:r.quantity}));
  const traceables=receipts.flatMap((r,i)=>[{id:100+i,qr_code_id:i+1,item_type:'RAW_MATERIAL_LOT',material_id:r.materialId,status:'CONSUMIDO',
    current_area_id:warehouseAreaId,quantity_initial:r.quantity,quantity_current:0},{id:110+i,qr_code_id:80+i,item_type:'RAW_MATERIAL_LOT',
    material_id:r.materialId,status:'EN_PROCESO',origin_area_id:warehouseAreaId,current_area_id:areaId,quantity_initial:r.quantity,quantity_current:r.quantity,unit:'KG',reference_folio:'ODC-TEST'}]);
  const links=receipts.map((r,i)=>({parent_qr_code_id:i+1,child_qr_code_id:80+i,parent_traceable_item_id:100+i,child_traceable_item_id:110+i,
    link_type:'DIVISION',quantity_used:r.quantity,quantity_generated:r.quantity,scrap_quantity:0,unit:'KG',process_area_id:areaId}));
  const traceMovements=receipts.flatMap((r,i)=>[{qr_code_id:i+1,traceable_item_id:100+i,movement_type:'RECEPCION_MP',quantity:r.quantity},
    {qr_code_id:i+1,traceable_item_id:100+i,movement_type:'TRANSFERENCIA_AREA',quantity:r.quantity,balance_after:0,from_area_id:warehouseAreaId,to_area_id:areaId},
    {qr_code_id:80+i,traceable_item_id:110+i,movement_type:'RECEPCION_AREA',quantity:r.quantity,balance_after:r.quantity,to_area_id:areaId}]);
  const events=[...qrIdentities.map(q=>({id:q.id,qr_code_id:q.id,event_type:'ASSIGNED'})),...receipts.flatMap((r,i)=>[
    {id:200+i,qr_code_id:i+1,event_type:'RECEPTION',entity_type:'LOTE',entity_id:String(r.lotId)},
    {id:210+i,qr_code_id:80+i,event_type:'TRANSFERENCIA_AREA',entity_type:'LOTE_HIJO',entity_id:String(60+i),from_status:'RESERVED_ORDER',to_status:'IN_WIP',performed_by:actorId}])];
  const startedProof={orderId:70,items:receipts.map((r,i)=>({materialId:r.materialId,lotId:r.lotId,itemId:60+i,childQrId:80+i}))};
  const childQrs=Object.fromEntries(receipts.map(r=>[r.materialId,`${r.qrCode}-SN1`]));
  return {namespace,actorId,requesterId,areaId,warehouseAreaId,locationId,orderUuid,qrIdentities,receipts,unit,orders,materials,lots,inventories,
    items,movements,codes,wip,traceables,links,traceMovements,events,startedProof,childQrs,priorEventIds:qrIdentities.map(q=>q.id)};
}
test('requires intact fulfilled quantities, genealogy, WIP and exactly one consumption per item',()=>{
  assert.equal(Object.keys(validateFulfilledOrder(fixture()).childQrs).length,6);
  for (const mutate of [x=>x.wip[0].amount--,x=>x.links[0].quantity_used--,x=>x.items[0].fulfilled_quantity--,
    x=>x.movements.push({...x.movements[1]}),x=>x.traceMovements.pop(),x=>x.lots[0].available_amount++,x=>x.codes[10].status='RESERVED_ORDER',
    x=>x.events.push({id:999,qr_code_id:80,event_type:'CONSUMPTION'})]) {
    const value=fixture(); mutate(value); assert.throws(()=>validateFulfilledOrder(value),{code:'RUN07_FULFILLED_ORDER_UNSAFE'});
  }
});
