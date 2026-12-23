'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {assertBoardSelection}=require('./run07-board-selection.v1.cjs');
function fixture() {
  const machine={id:2,code:'EXT-02',name:'Extrusora 02'};
  const active={id:3,extruder_id:2,formula_id:28,consumption_order_qr_id:'EXT-000000032',status:'ACTIVA'};
  const waiting={id:4,extruder_id:2,formula_id:29,consumption_order_qr_id:'EXT-000000033',status:'EN_ESPERA'};
  return {queues:{group:{machine,active,waiting:[waiting]},active,waiting},
    refs:{extruderId:2,activeQueue:{id:3,formulaId:28,qr:active.consumption_order_qr_id},
      waitingQueue:{id:4,formulaId:29,qr:waiting.consumption_order_qr_id}},
    scenario:{extruderId:2,extruderCode:'EXT-02'}};
}
test('requires exact selected machine and active/waiting QR identities',()=>{
  const f=fixture();assert.equal(assertBoardSelection(f.queues,f.refs,f.scenario).id,2);
  for(const mutate of [x=>x.queues.group.machine.code='EXT-03',x=>x.refs.waitingQueue.qr='OTHER',
    x=>x.queues.group.waiting.push({...x.queues.waiting}),x=>x.queues.active.status='PAUSADA',
    x=>x.refs.activeQueue.formulaId=99,x=>x.queues.waiting.extruder_id=3]) {
    const x=fixture();mutate(x);assert.throws(()=>assertBoardSelection(x.queues,x.refs,x.scenario),{code:'RUN07_BOARD_SELECTION_UNSAFE'});
  }
});
