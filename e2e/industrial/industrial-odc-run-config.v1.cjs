'use strict';
const { configuredCaptureScope } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
function buildOdcCaptureEnvironment({ runId, actorId, chain, env = {} }) {
  if (Object.keys(env).some(key => key.startsWith('TRACEFLOW_TEST_ONLY_ODC_'))) throw new Error('Inherited ODC capture settings are forbidden.');
  if (!['RUN-01', 'RUN-09'].includes(runId) || !/^[1-9]\d*$/.test(String(actorId || '')) ||
      !Number.isSafeInteger(Number(actorId))) throw new Error('An exact run and authenticated fixture actor ID are required.');
  const s = chain?.document?.scenario, catalog = chain?.document?.catalog;
  if (!s || !catalog || !Array.isArray(s.materialIds) || !Array.isArray(catalog.materials) ||
      s.materialIds.length !== 6 || catalog.materials.length !== 6) throw new Error('A sealed v5 six-material catalog is required.');
  const namespace = `TEST_ONLY:TF-${runId}-${s.executionKey}`;
  const pairs = s.materialIds.map((id, index) => `${Number(id)}:${Number(catalog.materials[index].quantity)}`);
  const configured = { TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE: '1', TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: String(actorId),
    TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: namespace, TRACEFLOW_TEST_ONLY_ODC_ITEMS: pairs.join(',') };
  configuredCaptureScope({ ...env, ...configured, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  return configured;
}
module.exports = { buildOdcCaptureEnvironment };
