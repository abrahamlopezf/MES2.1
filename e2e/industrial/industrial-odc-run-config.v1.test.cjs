'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildOdcCaptureEnvironment } = require('./industrial-odc-run-config.v1.cjs');
const { scopeFor, assertOdcCaptureReady, assertCapturedProof } = require('./industrial-odc-notification-proof.v1.cjs');
const { configuredCaptureScope, notificationScopeSha256 } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const v5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const key = '12345678-1234-4234-8234-123456789ABC';
const catalog = v5.buildCatalog(key);
const chain = { document: { catalog, scenario: { executionKey: key, materialIds: [41,42,43,44,45,46] } } };
const recipe = { items: chain.document.scenario.materialIds.map((materialId, i) => ({ materialId, quantity: catalog.materials[i].quantity })) };
const instanceId = '12345678-1234-4234-8234-123456789ABC';

test('scoped launches bind exact v5 items and separate namespaces for both runs', () => {
  for (const runId of ['RUN-01', 'RUN-09']) {
    const config = buildOdcCaptureEnvironment({ runId, actorId: 42, chain });
    const scope = configuredCaptureScope({ ...config, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
    assert.equal(scope.namespace, `TEST_ONLY:TF-${runId}-${key}`);
    assert.deepEqual(scope.items, recipe.items.map(row => [row.materialId, row.quantity]));
    assert.equal(notificationScopeSha256(scope), notificationScopeSha256(scopeFor({ namespace: scope.namespace, actorId: 42, recipe })));
  }
});

test('launch rejects inherited capture settings, unknown run and invalid actor', () => {
  assert.throws(() => buildOdcCaptureEnvironment({ runId: 'RUN-01', actorId: 42, chain,
    env: { TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: 'other' } }));
  assert.throws(() => buildOdcCaptureEnvironment({ runId: 'RUN-02', actorId: 42, chain }));
  assert.throws(() => buildOdcCaptureEnvironment({ runId: 'RUN-01', actorId: 0, chain }));
});

test('preflight and committed response require matching capture evidence', async () => {
  const scope = scopeFor({ namespace: `TEST_ONLY:TF-RUN-01-${key}`, actorId: 42, recipe });
  const data = { ...TARGET_IDENTITY, verified: true, instanceId, testOnlyOdcNotificationScopeSha256: notificationScopeSha256(scope) };
  const page = { request: { get: async () => ({ status: () => 200, json: async () => ({ data }) }) } };
  await assertOdcCaptureReady(page, scope, instanceId);
  data.testOnlyOdcNotificationScopeSha256 = 'wrong';
  await assert.rejects(assertOdcCaptureReady(page, scope, instanceId));
  const proof = { testOnly: true, namespace: scope.namespace, actorId: 42, delivery: 'CAPTURED_TEST_ONLY',
    recipientCount: 1, recipientSetSha256: 'a'.repeat(64) };
  assert.equal(assertCapturedProof(proof, scope), proof);
  for (const bad of [null, { ...proof, actorId: 43 }, { ...proof, namespace: 'other' },
    { ...proof, delivery: 'SENT' }, { ...proof, recipientCount: 0 }, { ...proof, recipientSetSha256: '' }]) {
    assert.throws(() => assertCapturedProof(bad, scope));
  }
});
