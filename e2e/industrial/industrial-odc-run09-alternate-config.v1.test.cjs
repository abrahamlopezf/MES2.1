'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRun09AlternateOdcEnvironment } = require('./industrial-odc-run09-alternate-config.v1.cjs');
const { configuredCaptureScope, notificationScopeSha256 } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { scopeFor } = require('./industrial-odc-notification-proof.v1.cjs');

function sample() {
  const materialIds = [11, 12, 13, 14, 15, 16], quantities = [220, 80, 60, 50, 45, 45];
  const materials = materialIds.map(id => ({ id, internal_code: `TEST_ONLY_${id}` }));
  const ingredients = materials.map((m, i) => ({ material_id: m.id, formula_id: 20, quantity: quantities[i], unit: 'KG' }));
  const formula = { code: 'TEST_ONLY_C', extruder_assignment_mode: 'FIXED', allowedExtruderMachineNumbers: [2, 4],
    batch_size_kg: 500, ingredients: materials.map((m, i) => ({ internal_code: m.internal_code, quantity: quantities[i] })) };
  return { actorId: 42, chain: { chainVersion: 3, version: 3, fileSha256: 'a'.repeat(64), document: { status: 'SEALED',
    extensionEvidence: { guards: { before: 60, after: 60 }, references: { executionKey: '12345678-1234-4234-8234-123456789ABC' },
      scenarios: { run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 20, formulaCode: formula.code, materialIds } },
      fixtureCatalog: { run06: { formula } }, insertedRecords: { materials, ingredients } } } } };
}

test('alternate startup binds exactly the six sealed C ingredients and RUN-09 namespace', () => {
  const input = sample(), config = buildRun09AlternateOdcEnvironment(input);
  const scope = configuredCaptureScope({ ...config, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
  const recipe = { items: input.chain.document.extensionEvidence.insertedRecords.ingredients.map(r => ({ materialId: r.material_id, quantity: r.quantity })) };
  assert.equal(scope.runId, 'RUN-09');
  assert.equal(notificationScopeSha256(scope), notificationScopeSha256(scopeFor({ namespace: scope.namespace, actorId: 42, recipe })));
});

test('rejects inherited scope, different recipe, invalid actor and unsealed evidence', () => {
  for (const mutate of [x => { x.env = { TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: '2' }; }, x => { x.actorId = 0; },
    x => { x.chain.document.status = 'DRAFT'; },
    x => { x.chain.document.extensionEvidence.insertedRecords.ingredients[0].quantity = 1; },
    x => { x.chain.document.extensionEvidence.scenarios.run06.materialIds[0] = 12; }]) {
    const x = sample(); mutate(x); assert.throws(() => buildRun09AlternateOdcEnvironment(x));
  }
});
