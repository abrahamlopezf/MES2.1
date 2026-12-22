'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {sealExtension}=require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const {makeV7MixPlan}=require('./run04-05-v7-contract.cjs');
const {buildV7OdcEnvironment}=require('./industrial-odc-run04-05-v7-config.cjs');
const {configuredCaptureScope,notificationScopeSha256}=require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const {scopeFor}=require('./industrial-odc-notification-proof.v1.cjs');
const key='b1544e7d-5adc-43d4-8903-5ab22578b5ae';
function sample(){
  const ids=[11,12,13,14,15,16], quantities=[220,80,60,50,45,45];
  return {fileSha256:'a'.repeat(64),document:sealExtension({version:7,status:'SEALED',extensionEvidence:{guards:{before:60,after:60},
    scenarios:{run0405:{status:'FIXTURE_ONLY_NOT_EXECUTED',fixtureNamespace:'TEST_ONLY:V7',extruderId:4,extruderCode:'EXT-04',
      formulaId:30,formulaCode:'TEST_ONLY_C',ptiProductId:40,ptiCode:'TEST_ONLY_PTI',color:'AZUL',batchSizeKg:500,materialIds:ids}},
    insertedRecordIds:{materialIds:ids},insertedRecords:{
      ingredients:ids.map((id,i)=>({material_id:id,formula_id:30,quantity:quantities[i],unit:'KG'}))}},
    inserted:{formulas:[{id:30,code:'TEST_ONLY_C',is_active:true,batch_size_kg:500}],
      pti_products:[{id:40,code:'TEST_ONLY_PTI',formula_id:30,is_active:true,color:'AZUL'}],
      extrusoras_formulas:[{formula_id:30,extruder_id:4,is_allowed:true}]}})};
}
test('V7 binds distinct runs to EXT04 and exact sealed recipe',()=>{
  for(const [runId,count] of [['RUN-04',1],['RUN-05',2]]){
    const chain=sample(), plan=makeV7MixPlan({runId,executionKey:key,chain});
    assert.equal(plan.extruderId,4);assert.equal(plan.containerCount,count);
    const config=buildV7OdcEnvironment({runId,executionKey:key,actorId:42,chain});
    const scope=configuredCaptureScope({...config,APP_ENV:'test',DB_TEST_PROFILE:'industrial-disposable'});
    const recipe={items:chain.document.extensionEvidence.insertedRecords.ingredients.map(i=>({materialId:i.material_id,quantity:i.quantity}))};
    assert.equal(notificationScopeSha256(scope),notificationScopeSha256(scopeFor({namespace:plan.fixtureNamespace,actorId:42,recipe})));
  }
});
test('unsealed, wrong machine, altered recipe, invalid key or inherited capture fail closed',()=>{
  const chain=sample();chain.document.extensionEvidence.scenarios.run0405.extruderId=5;
  assert.throws(()=>makeV7MixPlan({runId:'RUN-04',executionKey:key,chain}));
  chain.document=sealExtension(chain.document);
  chain.document.extensionEvidence.scenarios.run0405.extruderCode='EXT-05';chain.document=sealExtension(chain.document);
  assert.throws(()=>makeV7MixPlan({runId:'RUN-04',executionKey:key,chain}));
  assert.throws(()=>buildV7OdcEnvironment({runId:'RUN-04',executionKey:key,actorId:42,chain:sample(),env:{TRACEFLOW_TEST_ONLY_ODC_ITEMS:'x'}}));
  assert.throws(()=>makeV7MixPlan({runId:'RUN-04',executionKey:'bad',chain:sample()}));
});
test('consumes the actual V7 evidence shape without a database',()=>{
  const v7=require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
  const catalog=v7.buildCatalog(key), refs={extruderId:4,extruderCode:'EXT-04',machineNumber:4,ptiDestination:'TELARES_ROLLO'};
  const materials=catalog.materials.map((m,i)=>({id:11+i,internal_code:m.internal_code,name:m.name,description:m.description,material_code_id:21+i}));
  const inserted={materials,material_codes:catalog.materials.map((m,i)=>({id:21+i,code:m.code})),
    formulas:[{id:30,code:catalog.formulaCode,batch_size_kg:500,expected_yield_kg:500,allowed_extruders:[4],is_active:true}],
    pti_products:[{id:40,code:catalog.ptiCode,formula_id:30,extrusion_machine_id:4,unit_weight_kg:1,
      empty_spool_weight_kg:0.1,unit_weight_includes_spool_tare:true,is_active:true,color:'AZUL'}],
    extrusoras_formulas:[{id:50,formula_id:30,extruder_id:4,is_allowed:true}],
    formula_ingredients:catalog.materials.map((m,i)=>({material_id:11+i,formula_id:30,quantity:m.quantity,percentage:m.percentage,unit:'KG'}))};
  const chain={fileSha256:'a'.repeat(64),document:sealExtension({version:7,status:'SEALED',inserted,
    extensionEvidence:{guards:{before:60,after:60},...v7.evidenceFor(catalog,inserted,refs)}})};
  assert.equal(makeV7MixPlan({runId:'RUN-04',executionKey:key,chain}).formula.formulaCode,catalog.formulaCode);
  assert.ok(buildV7OdcEnvironment({runId:'RUN-05',executionKey:key,actorId:42,chain}).TRACEFLOW_TEST_ONLY_ODC_ITEMS);
});
