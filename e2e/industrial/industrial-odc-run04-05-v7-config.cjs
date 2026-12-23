'use strict';
const {makeV7MixPlan}=require('./run04-05-v7-contract.cjs');
const {configuredCaptureScope}=require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
function buildV7OdcEnvironment({runId,executionKey,actorId,chain,env={}}={}){
  if(Object.keys(env).some(k=>k.startsWith('TRACEFLOW_TEST_ONLY_ODC_')))throw new Error('Inherited ODC capture refused.');
  const plan=makeV7MixPlan({runId,executionKey,chain}),e=chain.document.extensionEvidence;
  const rows=e.insertedRecords?.ingredients;
  if(!Array.isArray(rows))throw new Error('Sealed ingredient rows required.');
  const pairs=plan.references.materialIds.map(id=>{
    const matches=rows.filter(r=>Number(r.material_id)===id&&Number(r.formula_id)===plan.formula.formulaId&&r.unit==='KG');
    if(matches.length!==1||!(Number(matches[0].quantity)>0))throw new Error('Exact sealed ingredient required.');
    return [id,Number(matches[0].quantity)];
  });
  if(pairs.reduce((sum,p)=>sum+p[1],0)!==500)throw new Error('Sealed recipe must total 500 kg.');
  const configured={TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE:'1',TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID:String(actorId),
    TRACEFLOW_TEST_ONLY_ODC_NAMESPACE:plan.fixtureNamespace,TRACEFLOW_TEST_ONLY_ODC_ITEMS:pairs.map(p=>p.join(':')).join(',')};
  configuredCaptureScope({...env,...configured,APP_ENV:'test',DB_TEST_PROFILE:'industrial-disposable'});
  return configured;
}
module.exports={buildV7OdcEnvironment};
