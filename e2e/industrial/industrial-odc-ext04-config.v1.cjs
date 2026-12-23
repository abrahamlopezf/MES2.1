'use strict';
const { buildRun09AlternateOdcEnvironment } = require('./industrial-odc-run09-alternate-config.v1.cjs');
const { configuredCaptureScope } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { makeExt04MixPlan } = require('./run04-05-ext04-contract.v1.cjs');

function buildExt04OdcEnvironment({ runId, executionKey, actorId, chain, env = {} } = {}) {
  if (!['RUN-04', 'RUN-05'].includes(runId)) throw new Error('Solo RUN-04/05 admiten captura EXT04.');
  const plan = makeExt04MixPlan({ runId, executionKey, chain });
  const configured = buildRun09AlternateOdcEnvironment({ actorId, chain: chain.parent || chain, env });
  configured.TRACEFLOW_TEST_ONLY_ODC_NAMESPACE = plan.fixtureNamespace;
  configuredCaptureScope({ ...env, ...configured, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  return configured;
}
module.exports = { buildExt04OdcEnvironment };
