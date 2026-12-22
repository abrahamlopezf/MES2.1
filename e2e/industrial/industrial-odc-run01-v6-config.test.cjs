'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sealExtension } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { configuredCaptureScope, notificationScopeSha256 } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { buildRun01V6OdcEnvironment } = require('./industrial-odc-run01-v6-config.cjs');

const key = 'A7C185EC-D14F-4A8D-970B-6BA15412C2D1';
function chain() {
  const ids = [11, 12, 13, 14, 15, 16], quantities = [220, 80, 60, 50, 45, 45];
  const namespace = `TEST_ONLY:TF-EXTRUDER-V6-${key}`;
  return { version: 6, fileSha256: 'a'.repeat(64), document: sealExtension({ format: 'traceflow-extruder-fixture-extension', version: 6, status: 'SEALED',
    scenario: { executionKey: key, namespace, materialIds: ids, formulaId: 30, formulaCode: 'F-EXT-TESTONLY-V6-X' },
    catalog: { executionKey: key, namespace, formulaCode: 'F-EXT-TESTONLY-V6-X', materials: quantities.map(quantity => ({ quantity })) },
    inserted: { formula_ingredients: ids.map((material_id, i) => ({ material_id, formula_id: 30, quantity: quantities[i], unit: 'KG' })) } }) };
}

test('RUN-01 V6 capture binds only the sealed six-item recipe and exact V6 namespace', () => {
  const c = chain(), config = buildRun01V6OdcEnvironment({ executionKey: key, actorId: 42, chain: c });
  const scope = configuredCaptureScope({ ...config, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  assert.equal(scope.namespace, `TEST_ONLY:TF-EXTRUDER-V6-${key}`);
  assert.equal(scope.runId, 'RUN-01');
  assert.deepEqual(scope.items, [[11, 220], [12, 80], [13, 60], [14, 50], [15, 45], [16, 45]]);
  assert.equal(notificationScopeSha256(scope), notificationScopeSha256({ namespace: scope.namespace, actorId: 42, items: scope.items }));
});

test('RUN-01 V6 capture refuses altered recipe, actor, namespace, key, or inherited scope', () => {
  assert.throws(() => buildRun01V6OdcEnvironment({ executionKey: key, actorId: 0, chain: chain() }));
  assert.throws(() => buildRun01V6OdcEnvironment({ executionKey: key, actorId: 42, chain: chain(), env: { TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: '9' } }));
  const altered = chain(); altered.document.inserted.formula_ingredients[0].quantity = 219;
  altered.document = sealExtension(altered.document);
  assert.throws(() => buildRun01V6OdcEnvironment({ executionKey: key, actorId: 42, chain: altered }));
  assert.throws(() => buildRun01V6OdcEnvironment({ executionKey: 'bad', actorId: 42, chain: chain() }));
});
