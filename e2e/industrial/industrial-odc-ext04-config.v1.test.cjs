'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildExt04OdcEnvironment } = require('./industrial-odc-ext04-config.v1.cjs');
const { configuredCaptureScope, createIndustrialOrderNotificationPolicy } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { notificationScopeSha256 } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { scopeFor } = require('./industrial-odc-notification-proof.v1.cjs');

function chain() {
  const machines = { sourceExtruderId: 2, destinationExtruderId: 4, sourceExtruderCode: 'EXT-02', destinationExtruderCode: 'EXT-04' };
  const materialIds = [11,12,13,14,15,16], quantities = [220,80,60,50,45,45];
  const materials = materialIds.map(id => ({ id, internal_code: `TEST_ONLY_${id}` }));
  const ingredients = materials.map((m,i) => ({ material_id: m.id, formula_id: 30, quantity: quantities[i], unit: 'KG' }));
  const formula = { code: 'TEST_ONLY_C', extruder_assignment_mode: 'FIXED', allowedExtruderMachineNumbers: [2,4],
    batch_size_kg: 500, ingredients: materials.map((m,i) => ({ internal_code: m.internal_code, quantity: quantities[i] })) };
  return { chainVersion: 3, version: 3, fileSha256: 'a'.repeat(64), document: { status: 'SEALED', extensionEvidence: {
    guards: { before: 60, after: 60 }, references: { ...machines, executionKey: '12345678-1234-4234-8234-123456789ABC' },
    scenarios: { run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 30, formulaCode: formula.code, ptiProductId: 40, materialIds } },
    fixtureCatalog: { fixtureNamespace: 'TEST_ONLY:CATALOG', run06: { ...machines, allowedExtruderIds: [2,4], formula } },
    insertedRecordIds: { formulaIds: [28,29,30], ptiProductIds: [38,39,40], materialIds }, insertedRecords: { materials, ingredients },
  } } };
}
const executionKey = 'b1544e7d-5adc-43d4-8903-5ab22578b5ae';
test('each run captures only its own six sealed items and UUID', () => {
  const hashes = [];
  for (const runId of ['RUN-04','RUN-05']) {
    const config = buildExt04OdcEnvironment({ runId, executionKey, actorId: 42, chain: { parent: chain() } });
    const scope = configuredCaptureScope({ ...config, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' });
    assert.equal(scope.runId, runId);
    assert.equal(scope.namespace, `TEST_ONLY:TF-${runId}-${executionKey}`);
    assert.equal(notificationScopeSha256(scope), notificationScopeSha256(scopeFor({ namespace: scope.namespace, actorId: 42,
      recipe: { items: chain().document.extensionEvidence.insertedRecords.ingredients.map(i => ({ materialId: i.material_id, quantity: i.quantity })) } })));
    hashes.push(notificationScopeSha256(scope));
  }
  assert.notEqual(hashes[0], hashes[1]);
});
test('invalid scope, inherited settings, changed recipe and disallowed machine fail closed', () => {
  for (const mutate of [x => { x.runId = 'RUN-06'; }, x => { x.executionKey = 'bad'; }, x => { x.actorId = 0; },
    x => { x.env = { TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: '99' }; },
    x => { x.chain.document.extensionEvidence.insertedRecords.ingredients[0].quantity = 1; },
    x => { x.chain.document.extensionEvidence.fixtureCatalog.run06.allowedExtruderIds = [2]; }]) {
    const input = { runId: 'RUN-04', executionKey, actorId: 42, chain: chain() }; mutate(input);
    assert.throws(() => buildExt04OdcEnvironment(input));
  }
});
test('backend capture rejects other actors, notes and item quantities', async () => {
  const config = buildExt04OdcEnvironment({ runId: 'RUN-05', executionKey, actorId: 42, chain: chain() });
  const env = { ...config, APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' };
  const prepare = createIndustrialOrderNotificationPolicy({ env, verifyTarget: async () => ({
    db: 'sistema_enterprise_qa_industrial_disposable', usr: 'traceflow_test_disposable_app', owner: 'traceflow_test_disposable_migrator',
    addr: '127.0.0.1', port: 5432, marker: 'traceflow-qa-industrial-disposable-v1' }) });
  const user = { id: 42, username: 'qa_release_extrusion', role: { code: 'SUPERVISOR_EXTRUSION' }, area: { id: 7, code: 'EXTRUSION' } };
  const body = { requesting_area_id: 7, notes: `${config.TRACEFLOW_TEST_ONLY_ODC_NAMESPACE}; TEST_ONLY RUN-05 mixture inputs`,
    items: chain().document.extensionEvidence.insertedRecords.ingredients };
  assert.equal((await prepare({ user, body })).testOnly, true);
  await assert.rejects(prepare({ user: { ...user, id: 43 }, body }));
  await assert.rejects(prepare({ user, body: { ...body, notes: body.notes + ' extra' } }));
  await assert.rejects(prepare({ user, body: { ...body, items: body.items.map((i, n) => n ? i : { ...i, quantity: 1 }) } }));
});
