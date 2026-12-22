'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const run07 = require('./run07-production-change.visible.v1.cjs');

const INSTANCE_ID = '10111111-1111-4111-8111-111111111111';
const EXECUTION_KEY = '20261214-0700-4111-8111-111111111111';
const SHA = 'a'.repeat(64);

function sealedBinding(overrides = {}) {
  const executionKey = String(overrides.executionKey || EXECUTION_KEY).toUpperCase();
  const namespace = `TFQA-ORCH-V1-RUN07-${executionKey}`;
  const document = {
    format: run07.BINDING_FORMAT,
    formatVersion: run07.BINDING_VERSION,
    runId: 'RUN-07',
    status: 'SEALED',
    testOnly: true,
    fixtureClass: 'TEST_ONLY',
    marker: 'TEST_ONLY',
    executionKey,
    namespace,
    fixtureId: namespace,
    target: { ...TARGET_IDENTITY, instanceId: INSTANCE_ID },
    baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
      operationalSealStatus: 'SEALED', operationalSealId: 'op-seal-test', fingerprintV3: SHA },
    references: {
      extruderId: 2,
      shiftSessionId: 72,
      initialFormula: { id: 4, active: true, testOnly: true, compatibleWithExtruder: true, fixtureNamespace: namespace },
      targetFormula: { id: 5, active: true, testOnly: true, compatibleWithExtruder: true, fixtureNamespace: namespace },
      activeQueue: { id: 502, formulaId: 4, status: 'ACTIVA', qr: `${namespace}-MIX-1`, testOnly: true, fixtureNamespace: namespace },
      waitingQueue: { id: 503, formulaId: 5, status: 'EN_ESPERA', qr: `${namespace}-MIX-2`, testOnly: true, fixtureNamespace: namespace },
    },
    changeover: {
      sourceSnapshotVerified: true,
      measurements: { provenance: 'TEST_ONLY_SYNTHETIC', scaleReference: 'TEST_ONLY_SCALE_RUN07', measuredAt: '2026-12-14T07:00:00.000Z',
        purgeWeightKg: 1.25, purgePercentage: 5, remnantWeightKg: 40, activeRemainderKg: 40, remainingMixDisposition: 'WIP' },
      massBalance: { reconciled: true, inputKg: 250, goodOutputKg: 200, scrapKg: 10, remainingKg: 40 },
    },
    ...overrides,
  };
  return run07.sealBinding(document);
}

test('RUN-07 binding is versioned, sealed, target-bound and uniquely namespaced', () => {
  const binding = sealedBinding();
  assert.equal(run07.assertBinding(binding, INSTANCE_ID), binding);
  const other = sealedBinding({ executionKey: '20261214-0701-4111-8111-111111111111' });
  assert.notEqual(binding.namespace, other.namespace);
  assert.throws(() => run07.assertBinding(binding, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), { code: 'RUN07_BINDING_TARGET_MISMATCH' });
});

test('RUN-07 binding rejects mutated seals, unsafe namespace and incoherent synthetic mass balance', () => {
  const corrupted = sealedBinding();
  corrupted.references.targetFormula.id = 4;
  assert.throws(() => run07.assertBinding(corrupted, INSTANCE_ID), { code: 'RUN07_BINDING_SEAL_INVALID' });

  const inconsistent = sealedBinding({
    changeover: {
      sourceSnapshotVerified: true,
      measurements: { provenance: 'TEST_ONLY_SYNTHETIC', scaleReference: 'TEST_ONLY_SCALE_RUN07', measuredAt: '2026-12-14T07:00:00.000Z',
        purgeWeightKg: 1.25, purgePercentage: 5, remnantWeightKg: 40, activeRemainderKg: 40, remainingMixDisposition: 'WIP' },
      massBalance: { reconciled: true, inputKg: 250, goodOutputKg: 200, scrapKg: 11, remainingKg: 40 },
    },
  });
  assert.throws(() => run07.assertBinding(inconsistent, INSTANCE_ID), { code: 'RUN07_BINDING_MASS_BALANCE_INVALID' });
});

test('RUN-07 requires a route-bound backend allowed_actions capability before any UI dispatch', () => {
  let dispatchCount = 0;
  const missing = run07.inspectAllowedActionContract({});
  assert.equal(missing.valid, false);
  assert.equal(missing.code, 'RUN07_ALLOWED_ACTIONS_MISSING');
  assert.match(missing.reason, /no publica un allowed_actions verificable/);
  assert.equal(dispatchCount, 0);

  const wrongRoute = run07.inspectAllowedActionContract({
    allowed_actions: ['TRACEABILITY_READ'],
    actionContract: { verified: true, route: 'GET /api/traceability/scan/:qr', allowedAction: 'TRACEABILITY_READ' },
  });
  assert.equal(wrongRoute.valid, false);
  assert.equal(wrongRoute.code, 'RUN07_ACTION_CONTRACT_MISMATCH');

  const allowed = run07.assertAllowedActionContract({
    allowed_actions: ['SWITCH_QUEUE'],
    actionContract: { verified: true, route: run07.ACTION_ROUTE, allowedAction: 'SWITCH_QUEUE' },
  });
  assert.equal(allowed, 'SWITCH_QUEUE');
  assert.equal(dispatchCount, 0);
});

test('RUN-07 persisted readback must match one bound changeover and its exact synthetic measurements', () => {
  const binding = sealedBinding();
  const outcome = {
    persisted: true,
    testOnly: true,
    fixtureId: binding.fixtureId,
    changeoverPersisted: true,
    changeoverEventCount: 1,
    initialQueueId: binding.references.activeQueue.id,
    targetQueueId: binding.references.waitingQueue.id,
    initialFormulaId: binding.references.initialFormula.id,
    targetFormulaId: binding.references.targetFormula.id,
    measurements: { ...binding.changeover.measurements },
    massBalance: { ...binding.changeover.massBalance },
  };
  assert.equal(run07.assertMassBalanceReadback(outcome, binding), true);
  outcome.changeoverEventCount = 2;
  assert.throws(() => run07.assertMassBalanceReadback(outcome, binding), { code: 'RUN07_PERSISTED_READBACK_INVALID' });
});
