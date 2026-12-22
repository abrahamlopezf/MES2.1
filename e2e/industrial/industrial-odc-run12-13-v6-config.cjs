'use strict';
const { resolveMixPlan } = require('./run12-13-v6-contract.cjs');
const { configuredCaptureScope } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
function buildV6OdcEnvironment({ runId, executionKey, actorId, chain, env = {} } = {}) {
  if (Object.keys(env).some(k=>k.startsWith('TRACEFLOW_TEST_ONLY_ODC_'))) throw new Error('Inherited ODC scope refused.');
  const plan=resolveMixPlan(chain,runId,executionKey), rows=chain.document.inserted.formula_ingredients;
  const items=plan.references.materialIds.map(id=>{
    const matches=rows.filter(r=>Number(r.material_id)===id && Number(r.formula_id)===plan.source.formulaId && r.unit==='KG');
    if(matches.length!==1) throw new Error('Exact sealed V6 ingredient required.');
    return `${id}:${Number(matches[0].quantity)}`;
  }).join(',');
  const configured={TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE:'1',TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID:String(actorId),
    TRACEFLOW_TEST_ONLY_ODC_NAMESPACE:plan.fixtureNamespace,TRACEFLOW_TEST_ONLY_ODC_ITEMS:items};
  configuredCaptureScope({...env,...configured,APP_ENV:'test',DB_TEST_PROFILE:'industrial-disposable'});
  return configured;
}
module.exports={buildV6OdcEnvironment};
