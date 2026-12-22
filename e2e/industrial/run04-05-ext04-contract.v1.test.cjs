'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeExt04MixPlan, queueSnapshot, assertExistingQueuesUnchanged } = require('./run04-05-ext04-contract.v1.cjs');

function chain() {
  const machines = { sourceExtruderId: 2, destinationExtruderId: 4, sourceExtruderCode: 'EXT-02', destinationExtruderCode: 'EXT-04' };
  const materialIds = [11,12,13,14,15,16];
  return { chainVersion: 3, document: { status: 'SEALED', extensionEvidence: {
    guards: { before: 60, after: 60 }, references: machines,
    scenarios: { run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 30, formulaCode: 'TEST_ONLY_C', ptiProductId: 40, materialIds } },
    fixtureCatalog: { fixtureNamespace: 'TEST_ONLY:CATALOG', run06: { ...machines, allowedExtruderIds: [2,4],
      formula: { batch_size_kg: 500, allowedExtruderMachineNumbers: [2,4] } } },
    insertedRecordIds: { formulaIds: [28,29,30], ptiProductIds: [38,39,40], materialIds },
  } } };
}
const executionKey = 'b1544e7d-5adc-43d4-8903-5ab22578b5ae';
test('both independent runs bind to sealed EXT04 and preserve container counts', () => {
  for (const [runId, count] of [['RUN-04',1],['RUN-05',2]]) {
    const plan = makeExt04MixPlan({ runId, executionKey, chain: chain() });
    assert.equal(plan.extruderId, 4);
    assert.equal(plan.extruderCode, 'EXT-04');
    assert.equal(plan.containerCount, count);
  }
});
test('reject a missing compatibility grant or inconsistent machine identity', () => {
  const invalid = chain(); invalid.document.extensionEvidence.fixtureCatalog.run06.allowedExtruderIds = [2];
  assert.throws(() => makeExt04MixPlan({ runId: 'RUN-04', executionKey, chain: invalid }), { code: 'RUN04_05_EXT04_NOT_ALLOWED' });
  const wrong = chain(); wrong.document.extensionEvidence.references.destinationExtruderCode = 'EXT-03';
  assert.throws(() => makeExt04MixPlan({ runId: 'RUN-04', executionKey, chain: wrong }));
});
test('existing queues must remain unchanged when waiting fixtures are added', () => {
  const group = { machine: { id: 4, code: 'EXT-04' }, active: { id: 1, consumption_order_qr_id: 'A', status: 'ACTIVA', priority: 1 }, waiting: [] };
  const before = queueSnapshot([group], 4);
  group.waiting.push({ id: 2, consumption_order_qr_id: 'B', status: 'EN_ESPERA', priority: 1 });
  assertExistingQueuesUnchanged(before, queueSnapshot([group], 4), [2]);
  group.active.status = 'PAUSADA';
  assert.throws(() => assertExistingQueuesUnchanged(before, queueSnapshot([group], 4), [2]));
});
