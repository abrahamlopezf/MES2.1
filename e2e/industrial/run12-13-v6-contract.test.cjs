'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {sealExtension}=require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const {resolveMixPlan}=require('./run12-13-v6-contract.cjs');
const {buildV6OdcEnvironment}=require('./industrial-odc-run12-13-v6-config.cjs');
const {configuredCaptureScope,notificationScopeSha256}=require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const {scopeFor}=require('./industrial-odc-notification-proof.v1.cjs');
const scrap=require('./run12-13-scrap.v6.cjs');
const {TARGET_IDENTITY}=require('./industrial-target-preflight.cjs');
const key='b1544e7d-5adc-43d4-8903-5ab22578b5ae';
function sample(){
  const ids=[11,12,13,14,15,16], qty=[220,80,60,50,45,45];
  const doc={version:6,status:'SEALED',target:{...TARGET_IDENTITY,instanceId:key},guards:{before:60,after:60},
    references:{extruderId:5,extruderCode:'EXT-05',machineNumber:5,ptiDestination:'TELARES_ROLLO'},
    catalog:{namespace:'TEST_ONLY:TF-EXTRUDER-V6-'+key,formulaCode:'TEST_ONLY_FORMULA',ptiCode:'TEST_ONLY_PTI',color:'AZUL',
      materials:ids.map((id,i)=>({quantity:qty[i]}))},
    inserted:{formulas:[{id:30,code:'TEST_ONLY_FORMULA',batch_size_kg:500}],
      pti_products:[{id:40,code:'TEST_ONLY_PTI',formula_id:30,extrusion_machine_id:5,telares_subarea_code:'TELARES_ROLLO',
        unit_weight_kg:1,empty_spool_weight_kg:0.1,unit_weight_includes_spool_tare:true}],
      extrusoras_formulas:[{id:50,extruder_id:5,formula_id:30,is_allowed:true}],
      materials:ids.map(id=>({id,name:'TEST_ONLY '+id,internal_code:'TEST_ONLY_'+id,description:'TEST_ONLY:TF-EXTRUDER-V6-'+key})),
      formula_ingredients:ids.map((id,i)=>({material_id:id,formula_id:30,quantity:qty[i],unit:'KG'}))}};
  return {document:sealExtension(doc),fileSha256:'a'.repeat(64)};
}
test('V6 binds each run to the exact sealed machine, 500 kg and separate namespace',()=>{
  const chain=sample(), a=resolveMixPlan(chain,'RUN-12',key), b=resolveMixPlan(chain,'RUN-13',key);
  assert.equal(a.extruderId,5);assert.equal(a.source.batchSizeKg,500);assert.notEqual(a.fixtureNamespace,b.fixtureNamespace);
  assert.equal(scrap.CONTRACT['RUN-12'].remainingKg,400);assert.equal(scrap.CONTRACT['RUN-13'].remainingKg,319.75);
});
test('reject unsealed changes, incorrect machine, wrong PTI, quantities and invalid run keys',()=>{
  for(const mutate of [x=>{x.document.references.extruderId=2;},x=>{x.document.inserted.pti_products[0].formula_id=9;},
    x=>{x.document.inserted.formula_ingredients[0].quantity=1;},x=>{x.document.guards.after=59;}]){
    const x=sample();mutate(x);assert.throws(()=>resolveMixPlan(x,'RUN-12',key));
    x.document=sealExtension(x.document);assert.throws(()=>resolveMixPlan(x,'RUN-12',key));
  }
  assert.throws(()=>resolveMixPlan(sample(),'RUN-12','bad'));assert.throws(()=>resolveMixPlan(sample(),'RUN-09',key));
});
test('ODC capture hash binds exact V6 items and rejects inherited settings',()=>{
  const chain=sample();
  for(const runId of ['RUN-12','RUN-13']){
    const config=buildV6OdcEnvironment({runId,executionKey:key,actorId:42,chain});
    const scope=configuredCaptureScope({...config,APP_ENV:'test',DB_TEST_PROFILE:'industrial-disposable'});
    const recipe={items:chain.document.inserted.formula_ingredients.map(x=>({materialId:x.material_id,quantity:x.quantity}))};
    assert.equal(notificationScopeSha256(scope),notificationScopeSha256(scopeFor({namespace:scope.namespace,actorId:42,recipe})));
  }
  assert.throws(()=>buildV6OdcEnvironment({runId:'RUN-12',executionKey:key,actorId:42,chain,env:{TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID:'1'}}));
  assert.throws(()=>buildV6OdcEnvironment({runId:'RUN-12',executionKey:key,actorId:0,chain}));
});
test('sealed preparation rejects a self-approver and wrong identity',()=>{
  const chain=sample(), plan=resolveMixPlan(chain,'RUN-12',key);
  const prepared={runId:'RUN-12',namespace:plan.fixtureNamespace,executionKey:key,target:{...TARGET_IDENTITY,instanceId:key},
    chainFileSha256:chain.fileSha256,shiftSessionId:1,supervisorUserId:2,extruderId:5,formulaId:30,ptiProductId:40,
    preparationId:3,queueId:4,containerTraceableId:6,mixtureQr:'QR',initialKg:500,remainingKg:500,
    rackIds:[7],rackQrCodes:['RACK'],productionEntryIds:[],approval:{actorUserId:2,approverUserId:9,approvalId:'A'},shiftCode:'TURNO_1'};
  assert.ok(scrap.sealPreparedBinding(prepared,chain,key));
  assert.throws(()=>scrap.sealPreparedBinding({...prepared,approval:{...prepared.approval,approverUserId:2}},chain,key));
  assert.throws(()=>scrap.sealPreparedBinding({...prepared,extruderId:2},chain,key));
});

test('V6 execution refuses TEST_ONLY scale values before any application request', async () => {
  const chain = sample(), plan = resolveMixPlan(chain, 'RUN-13', key);
  const binding = scrap.sealPreparedBinding({ runId: 'RUN-13', namespace: plan.fixtureNamespace, executionKey: key,
    target: { ...TARGET_IDENTITY, instanceId: key }, chainFileSha256: chain.fileSha256, shiftSessionId: 1,
    supervisorUserId: 2, extruderId: 5, formulaId: 30, ptiProductId: 40, preparationId: 3, queueId: 4,
    containerTraceableId: 6, mixtureQr: 'QR-RUN13-TEST', initialKg: 500, remainingKg: 320,
    rackIds: [7, 8], rackQrCodes: ['RACK-A', 'RACK-B'], productionEntryIds: [21, 22],
    approval: { actorUserId: 2, approverUserId: 9, approvalId: 'A' }, shiftCode: 'TURNO_1' }, chain, key);
  let requests = 0;
  const api = { async get() { requests++; }, async postOnce() { requests++; } };
  await assert.rejects(scrap.performScenario({ api, binding, chain, expectedInstanceId: key, journal: async () => {} }),
    { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
  assert.equal(requests, 0);
});
