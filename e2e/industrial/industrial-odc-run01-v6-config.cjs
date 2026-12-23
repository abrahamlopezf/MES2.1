'use strict';

const { configuredCaptureScope } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function refuse(message) { throw Object.assign(new Error(`RUN-01 V6 ODC capture refused: ${message}`), { code: 'RUN01_V6_ODC_SCOPE_INVALID' }); }

function buildRun01V6OdcEnvironment({ executionKey, actorId, chain, env = {} } = {}) {
  if (Object.keys(env).some(key => key.startsWith('TRACEFLOW_TEST_ONLY_ODC_'))) refuse('inherited capture settings');
  if (!UUID.test(String(executionKey || '')) || !/^[1-9]\d*$/.test(String(actorId || '')) || !Number.isSafeInteger(Number(actorId))) {
    refuse('sealed execution key and authenticated actor ID are required');
  }
  const doc = chain?.document, scenario = doc?.scenario, catalog = doc?.catalog, rows = doc?.inserted?.formula_ingredients;
  const key = String(executionKey).toUpperCase();
  const namespace = `TEST_ONLY:TF-EXTRUDER-V6-${key}`;
  if (doc?.version !== 6 || doc?.format !== 'traceflow-extruder-fixture-extension' || !/^[a-f0-9]{64}$/i.test(String(chain.fileSha256 || '')) || doc?.status !== 'SEALED' ||
      scenario?.executionKey !== key || scenario?.namespace !== namespace || catalog?.executionKey !== key || catalog?.namespace !== namespace ||
      !Array.isArray(scenario.materialIds) || scenario.materialIds.length !== 6 || new Set(scenario.materialIds.map(Number)).size !== 6 ||
      scenario.materialIds.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0) ||
      !Array.isArray(catalog.materials) || catalog.materials.length !== 6 || !Array.isArray(rows) || rows.length !== 6 ||
      Number(scenario.formulaId) <= 0 || !scenario.formulaCode || !catalog.formulaCode || scenario.formulaCode !== catalog.formulaCode) {
    refuse('sealed V6 RUN-01 catalog identity is incomplete');
  }
  const pairs = scenario.materialIds.map((materialId, index) => {
    const matches = rows.filter(row => Number(row.material_id) === Number(materialId) && Number(row.formula_id) === Number(scenario.formulaId));
    const expected = Number(catalog.materials[index]?.quantity);
    if (matches.length !== 1 || matches[0].unit !== 'KG' || !Number.isFinite(expected) || expected <= 0 || Number(matches[0].quantity) !== expected) {
      refuse('sealed material ingredient differs');
    }
    return [Number(materialId), expected];
  });
  if (pairs.reduce((sum, [, quantity]) => sum + quantity, 0) !== 500) refuse('sealed recipe must total 500 kg');
  const configured = {
    TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE: '1',
    TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: String(Number(actorId)),
    TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: namespace,
    TRACEFLOW_TEST_ONLY_ODC_ITEMS: pairs.map(([id, quantity]) => `${id}:${quantity}`).join(','),
  };
  configuredCaptureScope({ ...env, ...configured, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  return configured;
}

module.exports = { buildRun01V6OdcEnvironment };
