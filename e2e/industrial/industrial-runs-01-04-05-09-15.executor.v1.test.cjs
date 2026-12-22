'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FIXTURE_MARKER,
  createIndustrialRunFixtureBlueprint,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');
const {
  TARGET,
  UI_ORIGIN,
  API_ORIGIN,
  executeIndustrialRun,
} = require('./industrial-runs-01-04-05-09-15.executor.v1.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const EXECUTION_KEY = '6F31C3B4-7621-4F72-9975-5CA9DF29E100';

function persistedRecords(blueprint) {
  return ['preparation', 'mix_container', 'shift'].map((kind, index) => ({
    kind,
    id: `${blueprint.namespace}-${kind}-${index + 1}`,
    fixtureNamespace: blueprint.namespace,
    testOnlyMarker: FIXTURE_MARKER,
    persisted: true,
  }));
}

function buildReadback(blueprint) {
  const preparationId = `${blueprint.namespace}-preparation-1`;
  const containerId = `${blueprint.namespace}-container-1`;
  return {
    contractVersion: 1,
    runId: blueprint.runId,
    namespace: blueprint.namespace,
    readSource: 'APPLICATION_READBACK',
    persistedRecords: persistedRecords(blueprint),
    preparation: { persisted: true, testOnlyMarker: FIXTURE_MARKER, totalQuantityKg: 500 },
    containers: [{ persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-QR-1`, balanceKg: 500 }],
    traceabilityPath: {
      persisted: true,
      fixtureNamespace: blueprint.namespace,
      nodes: [
        { id: preparationId, kind: 'preparation', fixtureNamespace: blueprint.namespace, testOnlyMarker: FIXTURE_MARKER },
        { id: containerId, kind: 'mix_container', fixtureNamespace: blueprint.namespace, testOnlyMarker: FIXTURE_MARKER },
      ],
      edges: [{ from: preparationId, to: containerId }],
    },
    authorizationChecks: [{ endpoint: '/api/extrusion/mix', role: 'SUPERVISOR_EXTRUSION', observedStatus: 201 }],
  };
}

function makeContractAdapter(blueprint) {
  return {
    contractTestMode: true,
    readTargetIdentity: async () => ({ ...TARGET, verified: true, instanceId: INSTANCE_ID }),
    readNamespace: async (namespace) => ({ namespace, records: [] }),
    performThroughApprovedUi: async ({ step, fixture }) => ({
      step,
      fixtureNamespace: fixture.namespace,
      transport: 'APPROVED_UI',
      testOnlyMarker: FIXTURE_MARKER,
      completedThroughUi: true,
      httpStatus: 200,
      uiOrigin: UI_ORIGIN,
      apiOrigin: API_ORIGIN,
      requestObservations: [{ origin: API_ORIGIN, path: '/api/extrusion/mix', method: 'POST' }],
    }),
    readPersistedEvidence: async () => buildReadback(blueprint),
  };
}

test('offline contract execution can validate evidence shape without claiming an industrial run', async () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const result = await executeIndustrialRun({ blueprint, expectedInstanceId: INSTANCE_ID, adapter: makeContractAdapter(blueprint) });
  assert.equal(result.status, 'CONTRACT_ONLY');
  assert.equal(result.runId, 'RUN-04');
  assert.equal(result.steps.length, 4);
});

test('live execution fails before any UI action if the authorized target differs', async () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const adapter = makeContractAdapter(blueprint);
  adapter.contractTestMode = false;
  adapter.readTargetIdentity = async () => ({ ...TARGET, database: 'sistema_enterprise', verified: true, instanceId: INSTANCE_ID });
  let performed = false;
  adapter.performThroughApprovedUi = async () => { performed = true; throw new Error('must not execute'); };
  await assert.rejects(executeIndustrialRun({ blueprint, expectedInstanceId: INSTANCE_ID, adapter }), { code: 'TARGET_IDENTITY_MISMATCH' });
  assert.equal(performed, false);
});

test('live execution fails closed when the run namespace is already persisted', async () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const adapter = makeContractAdapter(blueprint);
  adapter.contractTestMode = false;
  adapter.readNamespace = async (namespace) => ({ namespace, records: [{ id: 'already-used' }] });
  let performed = false;
  adapter.performThroughApprovedUi = async () => { performed = true; throw new Error('must not execute'); };
  await assert.rejects(executeIndustrialRun({ blueprint, expectedInstanceId: INSTANCE_ID, adapter }), { code: 'FIXTURE_NAMESPACE_ALREADY_USED' });
  assert.equal(performed, false);
});

test('executor rejects a request outside the authorized loopback API origin', async () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const adapter = makeContractAdapter(blueprint);
  adapter.performThroughApprovedUi = async ({ step, fixture }) => ({
    step,
    fixtureNamespace: fixture.namespace,
    transport: 'APPROVED_UI',
    testOnlyMarker: FIXTURE_MARKER,
    completedThroughUi: true,
    httpStatus: 200,
    uiOrigin: UI_ORIGIN,
    apiOrigin: API_ORIGIN,
    requestObservations: [{ origin: 'https://example.invalid', path: '/api/extrusion/mix', method: 'POST' }],
  });
  await assert.rejects(executeIndustrialRun({ blueprint, expectedInstanceId: INSTANCE_ID, adapter }), { code: 'HTTP_SCOPE_REJECTED' });
});

