'use strict';
const v3=require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function check(ok,message){if(!ok)throw Object.assign(new Error(`RUN04/05 V7: ${message}`),{code:'RUN04_05_V7_INVALID'});}
function makeV7MixPlan({runId,executionKey,chain}){
  const d=chain?.document,e=d?.extensionEvidence,s=e?.scenarios?.run0405;
  check(['RUN-04','RUN-05'].includes(runId) && UUID.test(String(executionKey||'')) && d?.version===7 && d.status==='SEALED' &&
    v3.verifyExtensionSeal(d) && /^[a-f0-9]{64}$/i.test(chain.fileSha256||'') && e?.guards?.before===60 && e?.guards?.after===60 &&
    s?.status==='FIXTURE_ONLY_NOT_EXECUTED' && s.extruderCode==='EXT-04' && Number(s.extruderId)>0 &&
    Number(s.formulaId)>0 && typeof s.formulaCode==='string' && Number(s.ptiProductId)>0 && typeof s.ptiCode==='string' &&
    typeof s.fixtureNamespace==='string' && s.fixtureNamespace.includes('TEST_ONLY') && s.color==='AZUL' && Number(s.batchSizeKg)===500 &&
    Array.isArray(s.materialIds) && s.materialIds.length===6 && new Set(s.materialIds.map(Number)).size===6 &&
    s.materialIds.every(id=>Number.isSafeInteger(Number(id))&&Number(id)>0) &&
    JSON.stringify(s.materialIds.map(Number))===JSON.stringify(e.insertedRecordIds?.materialIds?.map(Number)),
  'sealed EXT04 formula, PTI and six dedicated materials required');
  const records=d.inserted, formula=records?.formulas?.find(x=>Number(x.id)===Number(s.formulaId));
  const pti=records?.pti_products?.find(x=>Number(x.id)===Number(s.ptiProductId));
  const matrix=records?.extrusoras_formulas?.filter(x=>Number(x.formula_id)===Number(s.formulaId)&&Number(x.extruder_id)===Number(s.extruderId)&&x.is_allowed===true);
  check(formula?.code===s.formulaCode && formula.is_active===true && Number(formula.batch_size_kg)===500 &&
    pti?.code===s.ptiCode && pti.is_active===true && Number(pti.formula_id)===Number(s.formulaId) && pti.color===s.color &&
    matrix?.length===1, 'sealed formula, PTI and machine compatibility must agree');
  const key=String(executionKey).toLowerCase();
  return Object.freeze({runId,executionKey:key,fixtureNamespace:`TEST_ONLY:TF-${runId}-${key}`,materialNamespace:s.fixtureNamespace,catalogNamespace:s.fixtureNamespace,
    extruderId:Number(s.extruderId),extruderCode:s.extruderCode,containerCount:runId==='RUN-04'?1:2,
    references:{materialIds:s.materialIds.map(Number)},formula:{formulaId:Number(s.formulaId),formulaCode:s.formulaCode,
      ptiProductId:Number(s.ptiProductId),ptiCode:s.ptiCode,color:s.color}});
}
module.exports={makeV7MixPlan};
