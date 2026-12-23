'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const { assertRun20ReadOnlyPreflight } = require('./run20-source-fixture-preflight.v1.cjs');

const parentV8 = { document: { inserted: { looms: [{ id: 27, code: 'TEST_ONLY_V8_LOOM_A1B2C3', is_active: true }],
  production_boms: [{ id: 61 }] } } };
function readback() {
  return { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', readOnly: true, writesAllowed: false,
    target: { ...TARGET_IDENTITY, instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763' },
    historical: { rowCount: 187, sha256: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d' },
    operational: { rowCount: 2216, sha256: '4c717f04a7e6e2a46d001812a7a23a401b185a90a10a2224f5fd98d1a2cb53bc' },
    fingerprintMatchesParent: true, guards: { active: true, count: 60 },
    testOnlyLoom: { id: 27, code: 'TEST_ONLY_V8_LOOM_A1B2C3', is_active: true, status: 'DISPONIBLE',
      current_wip_kg: 0, current_spools_count: 0, total_rolls_produced: 0,
      active_warp_rack_id: null, active_weft_rack_id: null, current_bom_id: 61 },
    loomActiveRunCount: 0, loomOpenQueueCount: 0, loomExistingRollCount: 0, testOnlyLoomReadOnly: true,
    machineQueueSnapshotBefore: { readOnly: true, writesAllowed: false, sha256: 'a'.repeat(64) },
    machineQueueSnapshotAfter: { readOnly: true, writesAllowed: false, sha256: 'a'.repeat(64) } };
}

test('RUN-20 preflight permits only exact sealed idle TEST_ONLY loom and unchanged read-only snapshot', () => {
  const result = assertRun20ReadOnlyPreflight(readback(), parentV8);
  assert.equal(result.eligibleForInsertPreflight, true);
  assert.equal(result.noLoomWrites, true);
});

for (const [name, mutate, code] of [
  ['wrong database', r => { r.target.database = 'sistema_enterprise_test'; }, 'RUN20_TARGET_GATE'],
  ['changed instance', r => { r.target.instanceId = '11111111-1111-4111-8111-111111111111'; }, 'RUN20_TARGET_GATE'],
  ['fingerprint mismatch', r => { r.operational.sha256 = 'b'.repeat(64); }, 'RUN20_PROTECTION_GATE'],
  ['less than 60 guards', r => { r.guards.count = 59; }, 'RUN20_PROTECTION_GATE'],
  ['wrong loom id', r => { r.testOnlyLoom.id = 28; }, 'RUN20_LOOM_NOT_IDLE'],
  ['active loom', r => { r.testOnlyLoom.status = 'EN_PRODUCCION'; }, 'RUN20_LOOM_NOT_IDLE'],
  ['nonzero WIP', r => { r.testOnlyLoom.current_wip_kg = 0.1; }, 'RUN20_LOOM_NOT_IDLE'],
  ['open loom run', r => { r.loomActiveRunCount = 1; }, 'RUN20_LOOM_NOT_IDLE'],
  ['changed machine queue snapshot', r => { r.machineQueueSnapshotAfter.sha256 = 'c'.repeat(64); }, 'RUN20_MACHINE_QUEUE_SNAPSHOT'],
]) {
  test(`RUN-20 preflight rejects ${name}`, () => {
    const r = readback(); mutate(r);
    assert.throws(() => assertRun20ReadOnlyPreflight(r, parentV8), error => error.code === code);
  });
}
