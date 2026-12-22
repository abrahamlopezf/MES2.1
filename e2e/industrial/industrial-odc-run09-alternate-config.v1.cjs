'use strict';

const { configuredCaptureScope } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');

function buildRun09AlternateOdcEnvironment({ actorId, chain, env = {} } = {}) {
  const check = (ok, message) => { if (!ok) throw new Error(`RUN-09 alternate ODC scope refused: ${message}`); };
  check(!Object.keys(env).some(k => k.startsWith('TRACEFLOW_TEST_ONLY_ODC_')), 'inherited capture settings');
  check(/^[1-9]\d*$/.test(String(actorId || '')) && Number.isSafeInteger(Number(actorId)), 'authenticated actor ID required');
  const e = chain?.document?.extensionEvidence, s = e?.scenarios?.run06;
  const formula = e?.fixtureCatalog?.run06?.formula, records = e?.insertedRecords;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  check(chain?.chainVersion === 3 && chain?.version === 3 && chain?.document?.status === 'SEALED' &&
    /^[a-f0-9]{64}$/i.test(chain?.fileSha256 || '') && e?.guards?.before === 60 && e?.guards?.after === 60 &&
    uuid.test(String(e?.references?.executionKey || '')) && s?.status === 'FIXTURE_ONLY_NOT_EXECUTED' &&
    formula?.code === s.formulaCode && formula?.extruder_assignment_mode === 'FIXED' &&
    formula?.allowedExtruderMachineNumbers?.includes(4) && Number(formula?.batch_size_kg) === 500,
  'verified sealed v3 RUN-06 C recipe required');
  const ids = (s.materialIds || []).map(Number);
  check(ids.length === 6 && new Set(ids).size === 6 && ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    Array.isArray(formula.ingredients) && formula.ingredients.length === 6 &&
    Array.isArray(records?.materials) && Array.isArray(records?.ingredients), 'six unique material identities required');
  const pairs = ids.map((id, index) => {
    const material = records.materials.find(row => Number(row.id) === id);
    const spec = formula.ingredients[index];
    const matches = records.ingredients.filter(row => Number(row.formula_id) === Number(s.formulaId) && Number(row.material_id) === id);
    const quantity = Number(spec.quantity);
    check(material?.internal_code === spec.internal_code && matches.length === 1 && matches[0].unit === 'KG' &&
      Number(matches[0].quantity) === quantity && Number.isFinite(quantity) && quantity > 0, 'sealed ingredient identity or quantity differs');
    return [id, quantity];
  });
  check(pairs.reduce((sum, row) => sum + row[1], 0) === 500, 'recipe must total 500 kg');
  const configured = {
    TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE: '1', TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: String(actorId),
    TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: `TEST_ONLY:TF-RUN-09-${e.references.executionKey}`,
    TRACEFLOW_TEST_ONLY_ODC_ITEMS: pairs.map(([id, qty]) => `${id}:${qty}`).join(','),
  };
  configuredCaptureScope({ ...env, ...configured, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  return configured;
}

module.exports = { buildRun09AlternateOdcEnvironment };
