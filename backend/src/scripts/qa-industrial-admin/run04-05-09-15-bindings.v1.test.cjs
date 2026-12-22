'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIndustrialRunFixtureBlueprint } = require('./industrial-run-fixtures.v1');
const { REQUIREMENTS, planBindings } = require('./run04-05-09-15-bindings.v1.cjs');

const key = '12345678-1234-4234-8234-123456789abc';
function blueprint(runId) {
  const syntheticMeasurements = runId === 'RUN-09' ? ['input', 'output'].map((kind) => ({
    kind, value: 1, unit: 'kg', marker: 'TEST_ONLY', provenance: 'TEST_ONLY_SYNTHETIC', physicalMeasurement: false,
  })) : [];
  return createIndustrialRunFixtureBlueprint({ runId, executionKey: key, syntheticMeasurements });
}
function evidence(fixture) {
  return { namespace: fixture.namespace, source: 'APPLICATION_READBACK', targetVerified: true,
    operationalSealVerified: true, namespaceUnused: true,
    bindings: Object.fromEntries(REQUIREMENTS[fixture.runId].map((name) => [name, {
      id: `TEST_ONLY-${name}`, source: 'APPLICATION_READBACK', verified: true, authorized: true,
      distinctVirginCount: 2, activeBomAuthorized: true,
    }])) };
}

for (const runId of Object.keys(REQUIREMENTS)) {
  test(`${runId} produces only a read-only plan with verified bindings`, () => {
    const fixture = blueprint(runId);
    const plan = planBindings(fixture, evidence(fixture));
    assert.equal(plan.status, 'READY_FOR_APPROVED_UI');
    assert.equal(plan.databaseWrites, false);
    assert.equal(plan.fixturePersisted, false);
  });
  test(`${runId} blocks missing seal, reused records and mismatched namespaces`, () => {
    const fixture = blueprint(runId);
    const input = evidence(fixture);
    input.operationalSealVerified = false;
    input.namespace = 'another-run';
    input.bindings[REQUIREMENTS[runId][0]].existingOperationalRecord = true;
    assert.equal(planBindings(fixture, input).status, 'BLOCKED');
  });
}

test('multiple containers and racks require sufficient distinct virgin QR evidence', () => {
  for (const [runId, pool] of [['RUN-05', 'virginQrPool'], ['RUN-09', 'rackQrPool']]) {
    const fixture = blueprint(runId);
    const input = evidence(fixture);
    input.bindings[pool].distinctVirginCount = 1;
    assert.equal(planBindings(fixture, input).status, 'BLOCKED');
  }
});

test('custody requires an active BOM destination authorization', () => {
  const fixture = blueprint('RUN-15');
  const input = evidence(fixture);
  input.bindings.destinationContract.activeBomAuthorized = false;
  assert.equal(planBindings(fixture, input).status, 'BLOCKED');
});
