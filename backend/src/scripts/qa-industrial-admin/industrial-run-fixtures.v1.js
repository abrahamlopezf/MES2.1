'use strict';

const crypto = require('node:crypto');

const FIXTURE_CONTRACT_VERSION = 1;
const FIXTURE_MARKER = 'TEST_ONLY';
const MEASUREMENT_PROVENANCE = 'TEST_ONLY_SYNTHETIC';
const PREPARATION_TOTAL_KG = 500;
const NAMESPACE_PREFIX = 'TFQA-ORCH-V1';
const SUPPORTED_RUNS = Object.freeze(['RUN-01', 'RUN-04', 'RUN-05', 'RUN-09', 'RUN-15']);

const RUN_CONTRACTS = Object.freeze({
  'RUN-01': Object.freeze({
    title: 'Almacén → Mezcla → Extrusión → Telares',
    entities: Object.freeze(['receipt', 'preparation', 'mix_container', 'shift', 'rack', 'loom_run', 'finished_roll']),
    steps: Object.freeze(['receive_material', 'prepare_mix', 'load_extruder', 'record_pti', 'ingress_rack', 'load_loom', 'finish_roll', 'read_genealogy']),
    evidence: Object.freeze(['persisted_chain', 'backend_balance_snapshot', 'traceability_path']),
    requiresAuthorizationEvidence: true,
  }),
  'RUN-04': Object.freeze({
    title: 'Mezcla en un contenedor',
    entities: Object.freeze(['preparation', 'mix_container', 'shift']),
    steps: Object.freeze(['prepare_mix', 'read_preparation', 'read_container', 'read_genealogy']),
    evidence: Object.freeze(['persisted_preparation', 'container_balances', 'traceability_path']),
    containerCount: 1,
    requiresAuthorizationEvidence: true,
  }),
  'RUN-05': Object.freeze({
    title: 'Mezcla en múltiples contenedores',
    entities: Object.freeze(['preparation', 'mix_container', 'shift']),
    steps: Object.freeze(['prepare_mix', 'read_preparation', 'read_containers', 'read_genealogy']),
    evidence: Object.freeze(['persisted_preparation', 'container_balances', 'traceability_path']),
    minimumContainerCount: 2,
    requiresAuthorizationEvidence: true,
  }),
  'RUN-09': Object.freeze({
    title: 'Cambio de rack',
    entities: Object.freeze(['preparation', 'mix_container', 'shift', 'production_entry', 'rack']),
    steps: Object.freeze(['load_extruder', 'record_pti', 'change_rack', 'read_racks', 'read_queue', 'read_genealogy']),
    evidence: Object.freeze(['persisted_racks', 'rack_capacity_snapshot', 'queue_snapshot', 'traceability_path']),
    minimumRackCount: 2,
    requiredSyntheticMeasurementKinds: Object.freeze(['input', 'output']),
    requiresAuthorizationEvidence: true,
  }),
  'RUN-15': Object.freeze({
    title: 'Custodia',
    entities: Object.freeze(['finished_roll', 'process_order', 'custody_transfer']),
    steps: Object.freeze(['read_active_destination_contract', 'create_process_order', 'pick_up_roll', 'confirm_receipt', 'read_custody', 'read_genealogy']),
    evidence: Object.freeze(['persisted_order', 'persisted_custody_event', 'traceability_path', 'rbac']),
    requiresAuthorizationEvidence: true,
    routeRoles: Object.freeze({
      corte: Object.freeze(['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_CORTE', 'SUPERVISOR_CORTE', 'OPERADOR_CORTE']),
      laminado: Object.freeze(['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO']),
      globo: Object.freeze(['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_GLOBO', 'SUPERVISOR_GLOBO', 'OPERADOR_GLOBO']),
    }),
  }),
});

class IndustrialRunFixtureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IndustrialRunFixtureError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new IndustrialRunFixtureError(code, message);
}

function normalizeRunId(runId) {
  const normalized = String(runId || '').trim().toUpperCase();
  if (!SUPPORTED_RUNS.includes(normalized)) fail('RUN_NOT_ASSIGNED', 'This fixture contract is not assigned to the requested run.');
  return normalized;
}

function normalizeExecutionKey(executionKey) {
  const value = String(executionKey || '').trim().toUpperCase();
  if (!/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89AB][A-F0-9]{3}-[A-F0-9]{12}$/.test(value)) {
    fail('EXECUTION_KEY_INVALID', 'Each industrial run requires a fresh UUID execution key.');
  }
  return value;
}

function createSyntheticMeasurement({ kind, value, unit, marker, provenance, physicalMeasurement, recordedBy = 'TEST_ONLY_FIXTURE' } = {}) {
  const normalizedKind = String(kind || '').trim().toLowerCase();
  const normalizedUnit = String(unit || '').trim().toLowerCase();
  const numericValue = Number(value);
  if (!normalizedKind || !normalizedUnit || !Number.isFinite(numericValue) || numericValue <= 0 ||
      marker !== FIXTURE_MARKER || provenance !== MEASUREMENT_PROVENANCE || physicalMeasurement !== false) {
    fail('SYNTHETIC_MEASUREMENT_INVALID', 'A synthetic measurement requires a named measure, unit and positive finite value.');
  }
  return Object.freeze({
    kind: normalizedKind,
    value: numericValue,
    unit: normalizedUnit,
    marker,
    provenance,
    physicalMeasurement,
    recordedBy: String(recordedBy || 'TEST_ONLY_FIXTURE'),
  });
}

function createIndustrialRunFixtureBlueprint({ runId, executionKey, containerCount, rackCount, syntheticMeasurements = [] } = {}) {
  const id = normalizeRunId(runId);
  const key = normalizeExecutionKey(executionKey);
  const contract = RUN_CONTRACTS[id];
  const count = containerCount == null ? (contract.containerCount || contract.minimumContainerCount || 1) : Number(containerCount);
  const rackTotal = rackCount == null ? (contract.minimumRackCount || 0) : Number(rackCount);
  if (!Number.isInteger(count) || count < 1 || (contract.containerCount && count !== contract.containerCount) ||
      (contract.minimumContainerCount && count < contract.minimumContainerCount)) {
    fail('CONTAINER_COUNT_INVALID', `${id} container count violates its existing scenario contract.`);
  }
  if (!Number.isInteger(rackTotal) || rackTotal < (contract.minimumRackCount || 0)) {
    fail('RACK_COUNT_INVALID', `${id} requires distinct rack identities per its existing scenario contract.`);
  }

  const namespace = `${NAMESPACE_PREFIX}-${id.replace('-', '')}-${key}`;
  if (namespace.includes('RUN16') || namespace.includes('TF-RUN-16')) fail('RUN16_REUSE_REJECTED', 'RUN-16 identities are not valid fixtures for this partition.');
  const measurementRows = syntheticMeasurements.map((row) => createSyntheticMeasurement(row));
  const requiredMeasurements = contract.requiredSyntheticMeasurementKinds || [];
  for (const kind of requiredMeasurements) {
    if (measurementRows.filter((row) => row.kind === kind).length !== 1) {
      fail('SYNTHETIC_MEASUREMENT_MISSING', `${id} requires exactly one explicitly synthetic TEST_ONLY ${kind} measurement.`);
    }
  }
  if (new Set(measurementRows.map((row) => row.kind)).size !== measurementRows.length) {
    fail('SYNTHETIC_MEASUREMENT_DUPLICATE', 'Synthetic measurement kinds must be unique within one fixture.');
  }

  const identityRequests = contract.entities.map((kind, index) => Object.freeze({
    kind,
    marker: FIXTURE_MARKER,
    fixtureKey: `${namespace}-${kind.toUpperCase()}-${String(index + 1).padStart(2, '0')}`,
    source: 'APPROVED_APPLICATION_FLOW',
    persistedId: null,
  }));
  if (id === 'RUN-04' || id === 'RUN-05') {
    for (let index = 0; index < count; index += 1) {
      identityRequests.push(Object.freeze({
        kind: 'mix_container_qr',
        marker: FIXTURE_MARKER,
        fixtureKey: `${namespace}-MIX-QR-${String(index + 1).padStart(2, '0')}`,
        source: 'AUTHORIZED_QR_GENERATOR',
        persistedId: null,
      }));
    }
  }
  if (id === 'RUN-09') {
    for (let index = 0; index < rackTotal; index += 1) {
      identityRequests.push(Object.freeze({
        kind: 'rack_qr',
        marker: FIXTURE_MARKER,
        fixtureKey: `${namespace}-RACK-QR-${String(index + 1).padStart(2, '0')}`,
        source: 'AUTHORIZED_QR_GENERATOR',
        persistedId: null,
      }));
    }
  }

  return Object.freeze({
    contractVersion: FIXTURE_CONTRACT_VERSION,
    status: 'BLUEPRINT_ONLY',
    runId: id,
    executionKey: key,
    namespace,
    testOnlyMarker: FIXTURE_MARKER,
    preparationTotalKg: [ 'RUN-01', 'RUN-04', 'RUN-05', 'RUN-09' ].includes(id) ? PREPARATION_TOTAL_KG : null,
    containerCount: [ 'RUN-04', 'RUN-05' ].includes(id) ? count : null,
    rackCount: id === 'RUN-09' ? rackTotal : null,
    identityRequests: Object.freeze(identityRequests),
    syntheticMeasurements: Object.freeze(measurementRows),
    requiredSteps: contract.steps,
    requiredEvidence: contract.evidence,
    sourceContracts: Object.freeze([
      'e2e/industrial/run-catalog.cjs',
      'QR_FIRST_FUNCTIONAL_SPEC.md',
      'backend/src/modules/corte/corte.access.js',
      'backend/src/modules/extrusion/extrusion.routes.js',
    ]),
  });
}

function validateIndustrialRunFixtureBlueprint(blueprint) {
  if (!blueprint || Number(blueprint.contractVersion) !== FIXTURE_CONTRACT_VERSION) fail('FIXTURE_VERSION_UNSUPPORTED', 'Fixture blueprint version is unsupported.');
  const expected = createIndustrialRunFixtureBlueprint({
    runId: blueprint.runId,
    executionKey: blueprint.executionKey,
    containerCount: blueprint.containerCount ?? undefined,
    rackCount: blueprint.rackCount ?? undefined,
    syntheticMeasurements: blueprint.syntheticMeasurements || [],
  });
  if (blueprint.status !== 'BLUEPRINT_ONLY' || blueprint.testOnlyMarker !== FIXTURE_MARKER || blueprint.namespace !== expected.namespace) {
    fail('FIXTURE_SCOPE_MISMATCH', 'Fixture namespace, marker or lifecycle status does not match the versioned contract.');
  }
  const requested = Array.isArray(blueprint.identityRequests) ? blueprint.identityRequests : [];
  const keys = new Set();
  for (const row of requested) {
    if (row.marker !== FIXTURE_MARKER || !String(row.fixtureKey || '').startsWith(`${expected.namespace}-`) || row.persistedId !== null) {
      fail('FIXTURE_IDENTITY_UNSAFE', 'Fixture identities must remain run-scoped, TEST_ONLY and unpersisted in a blueprint.');
    }
    if (keys.has(row.fixtureKey)) fail('FIXTURE_IDENTITY_DUPLICATE', 'Fixture identity keys must be unique.');
    keys.add(row.fixtureKey);
  }
  const identityProjection = (rows) => rows.map(({ kind, fixtureKey, source }) => `${kind}\u0000${fixtureKey}\u0000${source}`).sort();
  if (JSON.stringify(identityProjection(requested)) !== JSON.stringify(identityProjection(expected.identityRequests))) {
    fail('FIXTURE_IDENTITY_CONTRACT_MISMATCH', 'Fixture identities must match the complete versioned scenario blueprint.');
  }
  const measurements = Array.isArray(blueprint.syntheticMeasurements) ? blueprint.syntheticMeasurements : [];
  for (const row of measurements) {
    if (row.marker !== FIXTURE_MARKER || row.provenance !== MEASUREMENT_PROVENANCE || row.physicalMeasurement !== false || !Number.isFinite(Number(row.value))) {
      fail('MEASUREMENT_PROVENANCE_REJECTED', 'A measurement without an explicit synthetic TEST_ONLY marker is rejected.');
    }
  }
  return expected;
}

function assertRunEvidence(blueprint, evidence) {
  const contract = RUN_CONTRACTS[normalizeRunId(blueprint?.runId)];
  validateIndustrialRunFixtureBlueprint(blueprint);
  if (!evidence || evidence.runId !== blueprint.runId || evidence.namespace !== blueprint.namespace || evidence.contractVersion !== FIXTURE_CONTRACT_VERSION) {
    fail('EVIDENCE_SCOPE_MISMATCH', 'Persisted evidence must bind to this exact run, namespace and contract version.');
  }
  const records = Array.isArray(evidence.persistedRecords) ? evidence.persistedRecords : [];
  const kinds = new Set();
  for (const record of records) {
    if (record.persisted !== true || !record.id || record.testOnlyMarker !== FIXTURE_MARKER || record.fixtureNamespace !== blueprint.namespace) {
      fail('PERSISTENCE_EVIDENCE_REJECTED', 'Every evidence record must be persisted, run-scoped and explicitly marked TEST_ONLY.');
    }
    kinds.add(String(record.kind || '').trim());
  }
  for (const kind of contract.entities) {
    if (!kinds.has(kind)) fail('PERSISTED_ENTITY_MISSING', `Persisted evidence is missing required entity kind: ${kind}.`);
  }

  if ([ 'RUN-04', 'RUN-05' ].includes(blueprint.runId)) {
    const preparation = evidence.preparation;
    const containers = Array.isArray(evidence.containers) ? evidence.containers : [];
    const expectedContainerCount = blueprint.containerCount;
    if (!preparation?.persisted || preparation.testOnlyMarker !== FIXTURE_MARKER || preparation.totalQuantityKg !== PREPARATION_TOTAL_KG || containers.length !== expectedContainerCount) {
      fail('MIXTURE_PREPARATION_EVIDENCE_INVALID', 'Preparation must persist the contract total and requested fresh container count.');
    }
    if (containers.some((container) => container.persisted !== true || container.testOnlyMarker !== FIXTURE_MARKER || !container.qrIdentity || !Number.isFinite(Number(container.balanceKg)))) {
      fail('MIXTURE_CONTAINER_EVIDENCE_INVALID', 'Every container must have a persisted virgin QR identity and backend balance snapshot.');
    }
    const totalMilliKg = containers.reduce((sum, container) => sum + Math.round(Number(container.balanceKg) * 1000), 0);
    if (totalMilliKg !== PREPARATION_TOTAL_KG * 1000) fail('MIXTURE_BALANCE_MISMATCH', 'Backend container snapshots do not reconcile to the 500 kg preparation contract.');
    if (new Set(containers.map((container) => String(container.qrIdentity))).size !== containers.length) {
      fail('MIXTURE_QR_DUPLICATE', 'A physical mix container must have its own unique QR identity.');
    }
  }

  if (blueprint.runId === 'RUN-01') {
    if (evidence.backendBalanceVerified !== true || evidence.balanceSource !== 'BACKEND_READBACK') {
      fail('BACKEND_BALANCE_EVIDENCE_MISSING', 'RUN-01 needs the backend balance readback; the E2E runner must not calculate industrial quantities.');
    }
    assertTraceabilityPath(blueprint, evidence.traceabilityPath, ['receipt', 'preparation', 'mix_container', 'rack', 'loom_run', 'finished_roll']);
  }

  if (blueprint.runId === 'RUN-04' || blueprint.runId === 'RUN-05') {
    assertTraceabilityPath(blueprint, evidence.traceabilityPath, ['preparation', 'mix_container']);
  }

  if (blueprint.runId === 'RUN-09') {
    const racks = Array.isArray(evidence.racks) ? evidence.racks : [];
    if (racks.length < 2 || new Set(racks.map((rack) => String(rack.qrIdentity || ''))).size !== racks.length ||
        racks.some((rack) => rack.persisted !== true || rack.testOnlyMarker !== FIXTURE_MARKER || !Number.isFinite(Number(rack.currentQuantity)) || !Number.isFinite(Number(rack.capacity)))) {
      fail('RACK_EVIDENCE_INVALID', 'RUN-09 needs two distinct persisted TEST_ONLY rack snapshots with backend capacity values.');
    }
    if (racks.some((rack) => Number(rack.currentQuantity) > Number(rack.capacity))) fail('RACK_CAPACITY_EXCEEDED', 'A persisted rack quantity exceeds its backend-reported capacity.');
    const measurements = Array.isArray(evidence.syntheticMeasurements) ? evidence.syntheticMeasurements : [];
    for (const kind of contract.requiredSyntheticMeasurementKinds) {
      if (measurements.filter((row) => row.kind === kind && row.marker === FIXTURE_MARKER && row.provenance === MEASUREMENT_PROVENANCE && row.physicalMeasurement === false && Number.isFinite(Number(row.value)) && Number(row.value) > 0).length !== 1) {
        fail('RACK_MEASUREMENT_EVIDENCE_MISSING', `RUN-09 requires one marked synthetic ${kind} measurement.`);
      }
    }
    assertTraceabilityPath(blueprint, evidence.traceabilityPath, ['production_entry', 'rack']);
    if (evidence.backendBalanceVerified !== true || evidence.balanceSource !== 'BACKEND_READBACK') fail('RACK_BALANCE_EVIDENCE_MISSING', 'RUN-09 needs persisted backend input/output balance evidence.');
  }

  if (blueprint.runId === 'RUN-15') {
    const custody = evidence.custodyTransfer;
    if (!custody?.persisted || custody.testOnlyMarker !== FIXTURE_MARKER || custody.sourceRollQr !== custody.receivedRollQr ||
        !custody.orderId || !custody.destinationArea || !custody.routingLogId) {
      fail('CUSTODY_EVIDENCE_INVALID', 'RUN-15 must prove the same roll QR, order, destination and persisted routing/custody event.');
    }
    assertTraceabilityPath(blueprint, evidence.traceabilityPath, ['finished_roll', 'process_order', 'custody_transfer']);
    assertRun15RbacEvidence(evidence.rbac, contract.routeRoles);
  }

  if (contract.requiresAuthorizationEvidence && blueprint.runId !== 'RUN-15') {
    const checks = Array.isArray(evidence.authorizationChecks) ? evidence.authorizationChecks : [];
    if (!checks.length) fail('AUTHORIZATION_EVIDENCE_MISSING', 'The run must retain authenticated application authorization observations.');
    if (checks.some((row) => !row.endpoint || !row.role || !Number.isInteger(Number(row.observedStatus)) || Number(row.observedStatus) < 200 || Number(row.observedStatus) >= 300)) {
      fail('AUTHORIZATION_EVIDENCE_INVALID', 'Authorization observations must include an actor role and successful HTTP status.');
    }
  }
  return Object.freeze({ status: 'EVIDENCE_VALID', runId: blueprint.runId, namespace: blueprint.namespace, persistedRecordCount: records.length });
}

function assertTraceabilityPath(blueprint, path, requiredKinds) {
  if (!path || path.persisted !== true || path.fixtureNamespace !== blueprint.namespace) fail('TRACEABILITY_PATH_MISSING', 'Traceability must be read back from persisted application records.');
  const nodes = Array.isArray(path.nodes) ? path.nodes : [];
  const edges = Array.isArray(path.edges) ? path.edges : [];
  const scopedNodes = nodes.filter((node) => node.testOnlyMarker === FIXTURE_MARKER && node.fixtureNamespace === blueprint.namespace && node.id);
  const nodeIds = new Set(scopedNodes.map((node) => String(node.id)));
  const foundKinds = new Set(scopedNodes.map((node) => String(node.kind || '')));
  if (requiredKinds.some((kind) => !foundKinds.has(kind)) || !edges.length || edges.some((edge) => !nodeIds.has(String(edge.from)) || !nodeIds.has(String(edge.to)))) {
    fail('TRACEABILITY_PATH_INCOMPLETE', 'The persisted genealogy path is missing a required stage or contains an unbound edge.');
  }
  const adjacency = new Map();
  for (const edge of edges) {
    const values = adjacency.get(String(edge.from)) || [];
    values.push(String(edge.to));
    adjacency.set(String(edge.from), values);
  }
  const idsForKind = (kind) => scopedNodes.filter((node) => String(node.kind) === kind).map((node) => String(node.id));
  const reachable = (starts, targets) => {
    const targetSet = new Set(targets);
    const visited = new Set(starts);
    const pending = [...starts];
    while (pending.length) {
      const current = pending.shift();
      if (targetSet.has(current)) return true;
      for (const next of adjacency.get(current) || []) {
        if (visited.has(next)) continue;
        visited.add(next);
        pending.push(next);
      }
    }
    return false;
  };
  for (let index = 0; index < requiredKinds.length - 1; index += 1) {
    if (!reachable(idsForKind(requiredKinds[index]), idsForKind(requiredKinds[index + 1]))) {
      fail('TRACEABILITY_PATH_DISCONNECTED', `Persisted genealogy has no path from ${requiredKinds[index]} to ${requiredKinds[index + 1]}.`);
    }
  }
}

function assertRun15RbacEvidence(rbac, routeRoles) {
  const checks = Array.isArray(rbac?.checks) ? rbac.checks : [];
  const needed = ['corte', 'process', 'destination'];
  for (const route of needed) {
    const check = checks.find((row) => row.routeClass === route);
    if (!check || !check.authorizedRole || !Number.isInteger(Number(check.authorizedStatus)) || Number(check.authorizedStatus) < 200 || Number(check.authorizedStatus) >= 300 ||
        !routeRoles[check.area]?.includes(String(check.authorizedRole).toUpperCase()) || Number(check.deniedStatus) !== 403 || check.deniedRequestPersisted !== false) {
      fail('CUSTODY_RBAC_EVIDENCE_INVALID', `RUN-15 is missing successful and denied non-persisting RBAC evidence for ${route}.`);
    }
  }
}

function createExecutionKey() {
  return crypto.randomUUID().toUpperCase();
}

module.exports = {
  FIXTURE_CONTRACT_VERSION,
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  PREPARATION_TOTAL_KG,
  NAMESPACE_PREFIX,
  SUPPORTED_RUNS,
  RUN_CONTRACTS,
  IndustrialRunFixtureError,
  createExecutionKey,
  createSyntheticMeasurement,
  createIndustrialRunFixtureBlueprint,
  validateIndustrialRunFixtureBlueprint,
  assertRunEvidence,
};
