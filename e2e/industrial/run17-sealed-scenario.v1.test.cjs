'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');
const { sealedRun17Scenario } = require('./run17-sealed-scenario.v1.cjs');

function chain() {
  const machines = { sourceExtruderId: 2, destinationExtruderId: 4, sourceExtruderCode: 'EXT-02', destinationExtruderCode: 'EXT-04' };
  const fixture = { fixtureId: 'TF-RUN-17-ABCDEF123456RUN17', executionKey: 'ABCDEF123456RUN17', fixtureNamespace: 'TEST_ONLY:TF-RUN-17-ABCDEF123456RUN17' };
  return { chainVersion: 3, document: { status: 'SEALED', extensionEvidence: {
    guards: { before: 60, after: 60 }, references: { ...machines },
    fixtureCatalog: { run06: { ...machines }, run17: fixture },
    scenarios: { run17: { fixtureId: fixture.fixtureId, fixtureNamespace: fixture.fixtureNamespace, status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 31 } },
  } } };
}

test('RUN-17 resolves the execution key and exact sealed source without changing the seal', () => {
  const value = chain(), before = JSON.stringify(value);
  assert.equal(sealedRun06Machines(value).sourceExtruderId, 2);
  assert.equal(sealedRun17Scenario(value).executionKey, 'ABCDEF123456RUN17');
  assert.equal(sealedRun17Scenario(value).formulaId, 31);
  assert.equal(JSON.stringify(value), before);
});

test('reject mismatched machine or scenario identities', () => {
  const machines = chain(); machines.document.extensionEvidence.references.sourceExtruderId = 3;
  assert.throws(() => sealedRun06Machines(machines), { code: 'RUN06_MACHINE_REFERENCE_INVALID' });
  const scenario = chain(); scenario.document.extensionEvidence.scenarios.run17.fixtureNamespace += '-OTHER';
  assert.throws(() => sealedRun17Scenario(scenario), { code: 'RUN17_SCENARIO_REFERENCE_INVALID' });
  const missing = chain(); delete missing.document.extensionEvidence.fixtureCatalog.run17.executionKey;
  assert.throws(() => sealedRun17Scenario(missing), { code: 'RUN17_SCENARIO_REFERENCE_INVALID' });
});
