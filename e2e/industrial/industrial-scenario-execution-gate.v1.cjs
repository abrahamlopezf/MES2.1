'use strict';

// Fail-closed, no-write orchestration gate for future per-run E2E executors.
// It runs the existing sealed read-only industrial preflight, verifies the
// live health identity, and only then invokes an injected UI/API operation.

const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { FORMAT, VERSION, RUNS, buildFixtureIdentity } = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');

function assertReadyFixturePlan(plan) {
  if (!plan || plan.format !== FORMAT || plan.formatVersion !== VERSION || !Object.prototype.hasOwnProperty.call(RUNS, plan.runId) ||
      plan.testOnly !== true || plan.fixturePersisted !== false || plan.fixtureValues?.testOnly !== true ||
      plan.databaseWrites !== false || plan.mode !== 'PLAN_ONLY' ||
      plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || !Array.isArray(plan.blockers) || plan.blockers.length !== 0) {
    throw Object.assign(new Error('Industrial scenario fixture plan is blocked or violates the versioned TEST_ONLY contract.'), {
      code: plan?.status === 'BLOCKED' ? 'FIXTURE_PLAN_BLOCKED' : 'FIXTURE_PLAN_INVALID',
    });
  }
  let identity;
  try { identity = buildFixtureIdentity(plan.runId, plan.executionKey); } catch {
    throw Object.assign(new Error('Industrial scenario execution key is invalid.'), { code: 'FIXTURE_NAMESPACE_MISMATCH' });
  }
  if (plan.fixtureId !== identity.fixtureId || plan.namespace !== identity.namespace) {
    throw Object.assign(new Error('Industrial scenario fixture namespace does not match its run and execution key.'), { code: 'FIXTURE_NAMESPACE_MISMATCH' });
  }
  return true;
}

async function executeAfterIndustrialPreflight({
  plan,
  expectedInstanceId,
  getTargetResponse,
  verifyFixture,
  execute,
  preflight = industrialGlobalSetup,
}) {
  assertReadyFixturePlan(plan);
  if (typeof preflight !== 'function' || typeof getTargetResponse !== 'function' ||
      typeof verifyFixture !== 'function' || typeof execute !== 'function') {
    throw Object.assign(new Error('Industrial scenario executor requires sealed preflight, live target response, read-only fixture verification, and operation callbacks.'), {
      code: 'EXECUTION_CALLBACK_REQUIRED',
    });
  }

  // This helper is intentionally required before obtaining credentials or
  // sending any operation. It validates target, ACL/HBA, 60 guards and v3.
  await preflight();
  const live = await getTargetResponse();
  const target = assertIndustrialTargetResponse(live?.status, live?.body, expectedInstanceId);
  const fixtureProof = await verifyFixture(plan, target);
  if (!fixtureProof || fixtureProof.verified !== true || fixtureProof.testOnly !== true ||
      fixtureProof.fixtureId !== plan.fixtureId || fixtureProof.namespace !== plan.namespace) {
    throw Object.assign(new Error('Read-only fixture verification did not prove the exact TEST_ONLY namespace.'), {
      code: 'FIXTURE_READBACK_UNVERIFIED',
    });
  }
  return execute(Object.freeze({ plan, target, fixtureProof, preflightCompleted: true }));
}

module.exports = { assertReadyFixturePlan, executeAfterIndustrialPreflight };
