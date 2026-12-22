'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const extension = require('./run20-test-only-catalog-extension.v2.cjs');

const parentSeal = Object.freeze({
  status: 'SEALED',
  contractVersion: 3,
  fileSha256: 'a'.repeat(64),
  payloadSha256: 'b'.repeat(64),
  operationalFingerprint: 'c'.repeat(64),
  target: {
    profile: 'industrial-disposable',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  },
  guards: { active: true, count: 60 },
  historical: {
    rowCount: 187,
    sha256: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d',
    preserved: true,
  },
});

test('RUN-20 v2 builds an offline TEST_ONLY extension bounded to two catalog rows', () => {
  const artifact = extension.buildExtensionArtifact(parentSeal);
  assert.equal(artifact.status, 'PLAN_ONLY_NOT_EXECUTED');
  assert.equal(artifact.applied, false);
  assert.equal(artifact.databaseWrites, false);
  assert.equal(artifact.parentSeal.contractVersion, 3);
  assert.equal(artifact.priorExtensionV1.changed, false);
  assert.equal(artifact.catalogInsertContract.approvedRows.length, 2);
  assert.deepEqual(artifact.catalogInsertContract.approvedRows.map((row) => row.table), [
    'production_boms', 'laminado_specifications',
  ]);
  assert.deepEqual(artifact.exceptionManifest.categories, {
    FAMILY_CLARIFICATION: 6,
    IDENTITY_EVIDENCE_REQUIRED: 6,
    OUT_OF_SCOPE_OTR: 2,
  });
  assert.equal(artifact.exceptionManifest.totalRows, 14);
  assert.equal(artifact.exceptionManifest.imported, false);
  assert.equal(artifact.exceptionManifest.modified, false);
  assert.equal(extension.assertExtensionArtifact(artifact, parentSeal), true);
});

test('RUN-20 v2 rejects altered measurements, expanded catalog scope, or changed exception boundary', () => {
  const valid = extension.buildExtensionArtifact(parentSeal);
  const alteredMeasurement = structuredClone(valid);
  alteredMeasurement.approvedSyntheticPlan.fixtureValues.outputs[0].weightKg = 12;
  assert.throws(() => extension.assertExtensionArtifact(alteredMeasurement, parentSeal), {
    code: 'RUN20_V2_CONTRACT_INVALID',
  });

  const expandedScope = structuredClone(valid);
  expandedScope.catalogInsertContract.approvedRows.push({ table: 'pti_products', code: 'TEST_ONLY' });
  assert.throws(() => extension.assertExtensionArtifact(expandedScope, parentSeal), {
    code: 'RUN20_V2_CONTRACT_INVALID',
  });

  const changedExceptions = structuredClone(valid);
  changedExceptions.exceptionManifest.categories.IDENTITY_EVIDENCE_REQUIRED = 5;
  assert.throws(() => extension.assertExtensionArtifact(changedExceptions, parentSeal), {
    code: 'RUN20_V2_CONTRACT_INVALID',
  });
});

test('RUN-20 v2 does not accept a different parent or non-plan artifact state', () => {
  const valid = extension.buildExtensionArtifact(parentSeal);
  assert.throws(() => extension.assertExtensionArtifact(valid, {
    ...parentSeal,
    fileSha256: 'd'.repeat(64),
  }), { code: 'RUN20_V2_CONTRACT_INVALID' });

  const executable = structuredClone(valid);
  executable.databaseWrites = true;
  assert.throws(() => extension.assertExtensionArtifact(executable, parentSeal), {
    code: 'RUN20_V2_CONTRACT_INVALID',
  });
});
