'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  PREPARATION_TOTAL_KG,
  createSyntheticMeasurement,
  createIndustrialRunFixtureBlueprint,
  validateIndustrialRunFixtureBlueprint,
  assertRunEvidence,
} = require('./industrial-run-fixtures.v1');

const EXECUTION_KEY = '6F31C3B4-7621-4F72-9975-5CA9DF29E100';

function recordEvidence(blueprint, kinds) {
  return kinds.map((kind, index) => ({
    kind,
    id: `${blueprint.namespace}-${kind}-${index + 1}`,
    fixtureNamespace: blueprint.namespace,
    testOnlyMarker: FIXTURE_MARKER,
    persisted: true,
  }));
}

function traceabilityPath(blueprint, kinds) {
  const nodes = kinds.map((kind, index) => ({
    kind,
    id: `${blueprint.namespace}-node-${index + 1}`,
    fixtureNamespace: blueprint.namespace,
    testOnlyMarker: FIXTURE_MARKER,
  }));
  return {
    persisted: true,
    fixtureNamespace: blueprint.namespace,
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id })),
  };
}

test('blueprints are isolated by run and execution UUID and cannot borrow RUN-16 scope', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  assert.equal(blueprint.status, 'BLUEPRINT_ONLY');
  assert.equal(blueprint.testOnlyMarker, FIXTURE_MARKER);
  assert.match(blueprint.namespace, /^TFQA-ORCH-V1-RUN04-/);
  assert.equal(blueprint.identityRequests.every((row) => row.persistedId === null && row.marker === FIXTURE_MARKER), true);
  assert.equal(validateIndustrialRunFixtureBlueprint(blueprint).namespace, blueprint.namespace);
  assert.throws(() => createIndustrialRunFixtureBlueprint({ runId: 'RUN-16', executionKey: EXECUTION_KEY }), { code: 'RUN_NOT_ASSIGNED' });
});

test('blueprint validation rejects removed or altered TEST_ONLY identities', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  assert.throws(() => validateIndustrialRunFixtureBlueprint({ ...blueprint, identityRequests: blueprint.identityRequests.slice(1) }), { code: 'FIXTURE_IDENTITY_CONTRACT_MISMATCH' });
});

test('RUN-04 and RUN-05 bind container counts to the approved 500 kg preparation rule', () => {
  const one = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const many = createIndustrialRunFixtureBlueprint({ runId: 'RUN-05', executionKey: EXECUTION_KEY, containerCount: 3 });
  assert.equal(one.preparationTotalKg, PREPARATION_TOTAL_KG);
  assert.equal(one.containerCount, 1);
  assert.equal(many.containerCount, 3);
  assert.equal(many.identityRequests.filter((row) => row.kind === 'mix_container_qr').length, 3);
  assert.throws(() => createIndustrialRunFixtureBlueprint({ runId: 'RUN-05', executionKey: EXECUTION_KEY, containerCount: 1 }), { code: 'CONTAINER_COUNT_INVALID' });
  assert.throws(() => createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY, containerCount: 2 }), { code: 'CONTAINER_COUNT_INVALID' });
});

test('synthetic measurements require explicit TEST_ONLY provenance and are never labelled physical', () => {
  const measurement = createSyntheticMeasurement({ kind: 'input', value: 2.5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false });
  assert.deepEqual({ marker: measurement.marker, provenance: measurement.provenance, physicalMeasurement: measurement.physicalMeasurement }, {
    marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false,
  });
  assert.throws(() => createSyntheticMeasurement({ kind: 'output', value: 0, unit: 'kg' }), { code: 'SYNTHETIC_MEASUREMENT_INVALID' });
  assert.throws(() => createIndustrialRunFixtureBlueprint({ runId: 'RUN-09', executionKey: EXECUTION_KEY }), { code: 'SYNTHETIC_MEASUREMENT_MISSING' });
  assert.throws(() => createIndustrialRunFixtureBlueprint({
    runId: 'RUN-09', executionKey: EXECUTION_KEY,
    syntheticMeasurements: [{ kind: 'input', value: 2, unit: 'kg' }, { kind: 'output', value: 1, unit: 'kg' }],
  }), { code: 'SYNTHETIC_MEASUREMENT_INVALID' });
  const markedBlueprint = createIndustrialRunFixtureBlueprint({
    runId: 'RUN-09', executionKey: EXECUTION_KEY,
    syntheticMeasurements: [
      { kind: 'input', value: 2, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
      { kind: 'output', value: 1, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
    ],
  });
  assert.equal(markedBlueprint.syntheticMeasurements.length, 2);
});

test('RUN-04 evidence must show persisted, unique containers whose backend balances total 500 kg', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const evidence = {
    contractVersion: 1,
    runId: blueprint.runId,
    namespace: blueprint.namespace,
    persistedRecords: recordEvidence(blueprint, ['preparation', 'mix_container', 'shift']),
    preparation: { persisted: true, testOnlyMarker: FIXTURE_MARKER, totalQuantityKg: 500 },
    containers: [{ persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-QR-1`, balanceKg: 500 }],
    traceabilityPath: traceabilityPath(blueprint, ['preparation', 'mix_container']),
    authorizationChecks: [{ endpoint: '/api/extrusion/mix', role: 'SUPERVISOR_EXTRUSION', observedStatus: 201 }],
  };
  assert.equal(assertRunEvidence(blueprint, evidence).status, 'EVIDENCE_VALID');
  evidence.authorizationChecks = [];
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'AUTHORIZATION_EVIDENCE_MISSING' });
  evidence.authorizationChecks = [{ endpoint: '/api/extrusion/mix', role: 'SUPERVISOR_EXTRUSION', observedStatus: 403 }];
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'AUTHORIZATION_EVIDENCE_INVALID' });
  evidence.authorizationChecks = [{ endpoint: '/api/extrusion/mix', role: 'SUPERVISOR_EXTRUSION', observedStatus: 201 }];
  evidence.containers[0].balanceKg = 499.999;
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'MIXTURE_BALANCE_MISMATCH' });
});

test('RUN-05 rejects duplicate container QR identities even if the reported mass totals 500 kg', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-05', executionKey: EXECUTION_KEY, containerCount: 2 });
  const evidence = {
    contractVersion: 1,
    runId: blueprint.runId,
    namespace: blueprint.namespace,
    persistedRecords: recordEvidence(blueprint, ['preparation', 'mix_container', 'shift']),
    preparation: { persisted: true, testOnlyMarker: FIXTURE_MARKER, totalQuantityKg: 500 },
    containers: [
      { persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-QR-1`, balanceKg: 250 },
      { persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-QR-1`, balanceKg: 250 },
    ],
    traceabilityPath: traceabilityPath(blueprint, ['preparation', 'mix_container']),
    authorizationChecks: [{ endpoint: '/api/extrusion/mix', role: 'SUPERVISOR_EXTRUSION', observedStatus: 201 }],
  };
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'MIXTURE_QR_DUPLICATE' });
});

test('RUN-09 requires distinct racks within backend-reported capacity and marked synthetic input/output values', () => {
  const measurements = [
    { kind: 'input', value: 2.5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
    { kind: 'output', value: 2.25, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
  ];
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-09', executionKey: EXECUTION_KEY, syntheticMeasurements: measurements });
  const evidence = {
    contractVersion: 1,
    runId: blueprint.runId,
    namespace: blueprint.namespace,
    persistedRecords: recordEvidence(blueprint, ['preparation', 'mix_container', 'shift', 'production_entry', 'rack']),
    racks: [
      { persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-RACK-1`, currentQuantity: 1, capacity: 10 },
      { persisted: true, testOnlyMarker: FIXTURE_MARKER, qrIdentity: `${blueprint.namespace}-RACK-2`, currentQuantity: 1, capacity: 10 },
    ],
    syntheticMeasurements: blueprint.syntheticMeasurements,
    backendBalanceVerified: true,
    balanceSource: 'BACKEND_READBACK',
    traceabilityPath: traceabilityPath(blueprint, ['production_entry', 'rack']),
    authorizationChecks: [{ endpoint: '/api/extrusion/rack/scan', role: 'SUPERVISOR_EXTRUSION', observedStatus: 201 }],
  };
  assert.equal(assertRunEvidence(blueprint, evidence).status, 'EVIDENCE_VALID');
  evidence.racks[0].currentQuantity = 11;
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'RACK_CAPACITY_EXCEEDED' });
});

test('RUN-15 requires the same roll QR, persisted custody lineage and authorized/denied area roles', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-15', executionKey: EXECUTION_KEY });
  const evidence = {
    contractVersion: 1,
    runId: blueprint.runId,
    namespace: blueprint.namespace,
    persistedRecords: recordEvidence(blueprint, ['finished_roll', 'process_order', 'custody_transfer']),
    custodyTransfer: {
      persisted: true,
      testOnlyMarker: FIXTURE_MARKER,
      sourceRollQr: `${blueprint.namespace}-ROLL-1`,
      receivedRollQr: `${blueprint.namespace}-ROLL-1`,
      orderId: 'order-test-1',
      destinationArea: 'LAMINADO',
      routingLogId: 'routing-test-1',
    },
    traceabilityPath: traceabilityPath(blueprint, ['finished_roll', 'process_order', 'custody_transfer']),
    rbac: { checks: [
      { routeClass: 'corte', area: 'corte', authorizedRole: 'ADMIN_CORTE', authorizedStatus: 201, deniedStatus: 403, deniedRequestPersisted: false },
      { routeClass: 'process', area: 'laminado', authorizedRole: 'SUPERVISOR_LAMINADO', authorizedStatus: 200, deniedStatus: 403, deniedRequestPersisted: false },
      { routeClass: 'destination', area: 'laminado', authorizedRole: 'OPERADOR_LAMINADO', authorizedStatus: 200, deniedStatus: 403, deniedRequestPersisted: false },
    ] },
  };
  assert.equal(assertRunEvidence(blueprint, evidence).status, 'EVIDENCE_VALID');
  evidence.custodyTransfer.receivedRollQr = `${blueprint.namespace}-OTHER-ROLL`;
  assert.throws(() => assertRunEvidence(blueprint, evidence), { code: 'CUSTODY_EVIDENCE_INVALID' });
});

