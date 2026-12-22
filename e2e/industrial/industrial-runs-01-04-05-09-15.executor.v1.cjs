'use strict';

const {
  FIXTURE_MARKER,
  RUN_CONTRACTS,
  IndustrialRunFixtureError,
  validateIndustrialRunFixtureBlueprint,
  assertRunEvidence,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');

const TARGET = Object.freeze({
  profile: 'industrial-disposable',
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  runtimeRole: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-industrial-disposable-v1',
});
const UI_ORIGIN = 'http://127.0.0.1:5174';
const API_ORIGIN = 'http://127.0.0.1:4001';

function blocked(code, message) {
  throw new IndustrialRunFixtureError(code, message);
}

function verifyTargetIdentity(observed, expectedInstanceId) {
  if (!observed || observed.verified !== true || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(expectedInstanceId || ''))) {
    blocked('TARGET_PREFLIGHT_UNVERIFIED', 'The live industrial target and protected instance UUID are required before any UI operation.');
  }
  const mismatches = Object.entries({ ...TARGET, instanceId: expectedInstanceId })
    .filter(([key, value]) => (key === 'port' ? Number(observed[key]) : observed[key]) !== value)
    .map(([key]) => key);
  if (mismatches.length) blocked('TARGET_IDENTITY_MISMATCH', `The live target differs from the authorized industrial identity: ${mismatches.join(', ')}.`);
  return true;
}

function assertFreshNamespaceSnapshot(snapshot, namespace) {
  if (!snapshot || snapshot.namespace !== namespace || !Array.isArray(snapshot.records)) {
    blocked('FIXTURE_FRESHNESS_UNPROVEN', 'A read-only application snapshot for the unique run namespace is required.');
  }
  if (snapshot.records.length) blocked('FIXTURE_NAMESPACE_ALREADY_USED', 'This run namespace already has persisted records; use a new execution UUID.');
  return true;
}

function assertUiStepResult(step, result, namespace) {
  if (!result || result.step !== step || result.fixtureNamespace !== namespace || result.transport !== 'APPROVED_UI' ||
      result.testOnlyMarker !== FIXTURE_MARKER || result.completedThroughUi !== true ||
      result.uiOrigin !== UI_ORIGIN || result.apiOrigin !== API_ORIGIN ||
      !Number.isInteger(Number(result.httpStatus)) || Number(result.httpStatus) < 200 || Number(result.httpStatus) >= 300) {
    blocked('UI_STEP_NOT_VERIFIED', `Scenario step ${step} did not complete through the approved UI with a run-scoped TEST_ONLY result.`);
  }
  const requests = Array.isArray(result.requestObservations) ? result.requestObservations : [];
  if (!requests.length || requests.some((request) => request.origin !== API_ORIGIN || !String(request.path || '').startsWith('/api/') ||
      !['GET', 'POST', 'PUT', 'PATCH'].includes(String(request.method || '').toUpperCase()))) {
    blocked('HTTP_SCOPE_REJECTED', `Scenario step ${step} contains an unverified, remote or prohibited HTTP request.`);
  }
  if (Array.isArray(result.outboundSideEffects) && result.outboundSideEffects.length) {
    blocked('OUTBOUND_EFFECT_REJECTED', `Scenario step ${step} reported an outbound side effect.`);
  }
}

async function executeIndustrialRun({ blueprint, expectedInstanceId, adapter } = {}) {
  const fixture = validateIndustrialRunFixtureBlueprint(blueprint);
  const contract = RUN_CONTRACTS[fixture.runId];
  if (!adapter || typeof adapter.readTargetIdentity !== 'function' || typeof adapter.readNamespace !== 'function' ||
      typeof adapter.performThroughApprovedUi !== 'function' || typeof adapter.readPersistedEvidence !== 'function') {
    blocked('EXECUTOR_ADAPTER_MISSING', 'A Playwright adapter for the real application UI and read-only readbacks is required.');
  }

  const targetIdentity = await adapter.readTargetIdentity();
  verifyTargetIdentity(targetIdentity, expectedInstanceId);

  const initial = await adapter.readNamespace(fixture.namespace);
  assertFreshNamespaceSnapshot(initial, fixture.namespace);

  const stepResults = [];
  for (const step of contract.steps) {
    const result = await adapter.performThroughApprovedUi({
      runId: fixture.runId,
      step,
      fixture,
      testOnlyMarker: FIXTURE_MARKER,
    });
    assertUiStepResult(step, result, fixture.namespace);
    stepResults.push(Object.freeze({ step, httpStatus: Number(result.httpStatus), transport: result.transport }));
  }

  const evidence = await adapter.readPersistedEvidence(fixture.namespace, fixture.runId);
  if (evidence?.readSource !== 'APPLICATION_READBACK') {
    blocked('PERSISTED_READBACK_REQUIRED', 'E2E evidence must come from authenticated application read endpoints, not an in-memory fixture.');
  }
  const evidenceResult = assertRunEvidence(fixture, evidence);
  if (adapter.contractTestMode === true) {
    return Object.freeze({ status: 'CONTRACT_ONLY', runId: fixture.runId, namespace: fixture.namespace, steps: stepResults, evidenceResult });
  }
  if (adapter.contractTestMode !== false || targetIdentity.instanceId !== expectedInstanceId || evidence.actualUiSession !== true) {
    blocked('LIVE_UI_SESSION_UNPROVEN', 'Only a live, authenticated application UI session can produce industrial RUN evidence.');
  }
  return Object.freeze({ status: 'PASS', runId: fixture.runId, namespace: fixture.namespace, steps: stepResults, evidenceResult });
}

module.exports = {
  TARGET,
  UI_ORIGIN,
  API_ORIGIN,
  verifyTargetIdentity,
  assertFreshNamespaceSnapshot,
  assertUiStepResult,
  executeIndustrialRun,
};

