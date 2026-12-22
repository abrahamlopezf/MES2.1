'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const {
  CONTRACT_VERSION,
  HISTORICAL_BASELINE_SHA256,
  buildFixtureManifest,
  validateSafetyEvidence,
  validateReadModel,
  validatePersistedOutcome,
  executeIndustrialRun,
} = require('./run06-07-08-12-executors.cjs');

const INSTANCE_ID = '10111111-1111-4111-8111-111111111111';
const INSTANT = new Date('2026-12-14T18:00:00.000Z');
const DIGEST = 'a'.repeat(64);

function safetyEvidence(overrides = {}) {
  return {
    checkedAt: INSTANT.toISOString(),
    target: { ...TARGET_IDENTITY, instanceId: INSTANCE_ID },
    guards: { active: true, countBefore: 60, countAfter: 60 },
    baseline: {
      historicalPreserved: true,
      historicalRowCount: 187,
      historicalSha256: HISTORICAL_BASELINE_SHA256,
      protectedTableContractVerified: true,
      operationalSealStatus: 'SEALED',
      operationalSealId: 'sealed-before-run-007',
    },
    fingerprintV3: { version: 'v3', before: DIGEST, after: DIGEST },
    runtimeAcl: {
      verified: true, database: TARGET_IDENTITY.database, role: TARGET_IDENTITY.runtimeRole,
      leastPrivilege: true, superuser: false, createdb: false, createrole: false,
      masterDataWriteAllowed: false, effectivePermissionVerified: true,
    },
    hba: { verified: true, otherDatabasesRejected: true, remoteTlsRequired: true, loopbackOnly: true },
    ...overrides,
  };
}

function baseReadModel(runId, fixture) {
  const base = {
    testOnly: true,
    fixtureId: fixture.fixtureId,
    identityCollision: false,
    fixtureIdentitiesUnused: true,
    allowedActions: runId === 'RUN-08' ? [] : [`TEST_ONLY_${runId}_ALLOWED_ACTION`],
    actionContract: runId === 'RUN-08' ? null : {
      verified: true,
      route: {
        'RUN-06': 'POST /queue/transfer-container',
        'RUN-07': 'POST /queue/switch',
        'RUN-12': 'POST /scrap',
      }[runId],
      allowedAction: `TEST_ONLY_${runId}_ALLOWED_ACTION`,
    },
    shift: { id: 72, status: 'ABIERTO' },
  };
  if (runId === 'RUN-06') Object.assign(base, {
    sourceExtruder: { id: 1, active: true, authorized: true },
    destinationExtruder: { id: 2, active: true, authorized: true },
    queue: { id: 501, extruderId: 1, status: 'EN_ESPERA', mixtureQr: fixture.identityNamespace.mixtureQr, productionCount: 0, loadEventCount: 0, balanceKg: 250 },
    traceability: { preparedMix: true, linkedToPreparation: true, preparationId: 801 },
  });
  if (runId === 'RUN-07') Object.assign(base, {
    initialFormula: { id: 4, active: true, testOnly: true, compatible: true },
    targetFormula: { id: 5, active: true, testOnly: true, compatible: true },
    production: { active: true, queueId: 502, formulaId: 4 },
    changeoverInputs: { sourceSnapshotVerified: true, massBalanceInputsVerified: true, requiredWeighingsSatisfied: true },
  });
  if (runId === 'RUN-08') Object.assign(base, {
    mixture: { active: true, testOnly: true, qr: fixture.identityNamespace.mixtureQr, quantityKg: 250 },
    ptiCompatibilityCases: [
      { existingCatalogReference: 'pti-catalog-ref-compatible', catalogActive: true, contractEvidenceVerified: true, compatibility: 'COMPATIBLE' },
      { existingCatalogReference: 'pti-catalog-ref-incompatible', catalogActive: true, contractEvidenceVerified: true, compatibility: 'INCOMPATIBLE' },
    ],
  });
  if (runId === 'RUN-12') Object.assign(base, {
    production: { active: true, testOnly: true, qr: fixture.identityNamespace.productionQr, availableKg: 250 },
    scrapAuthorization: { approved: true, categoryId: 3, reasonId: 4, catalogActive: true },
    measurement: { source: 'verified-scale', weightKg: 2.4, measuredAt: '2026-12-14T18:01:00.000Z', operatorId: 71, deviceReference: 'scale-ref-001' },
  });
  return base;
}

function validOutcome(runId, fixture, before) {
  const common = { persisted: true, testOnly: true, fixtureId: fixture.fixtureId };
  if (runId === 'RUN-06') return {
    ...common, transferEventCount: 1, transferEventType: 'TRASLADO_MEZCLA_EXTRUSORA', queueId: before.queue.id,
    fromExtruderId: 1, toExtruderId: 2, balanceBeforeKg: 250, balanceAfterKg: 250,
    mixtureQr: fixture.identityNamespace.mixtureQr,
  };
  if (runId === 'RUN-07') return {
    ...common, changeoverPersisted: true, changeoverEventCount: 1, initialFormulaId: 4, targetFormulaId: 5,
    massBalance: { reconciled: true, inputKg: 250, goodOutputKg: 200, scrapKg: 10, remainingKg: 40 },
  };
  if (runId === 'RUN-08') return {
    ...common, compatibilityDecision: 'COMPATIBLE', outputQr: fixture.identityNamespace.outputQr,
    traceabilityLinkCount: 1, quantityBeforeKg: 250, quantityAfterKg: 250,
  };
  return {
    ...common, scrapEventCount: 1, measurementMethod: 'PESAJE_DIRECTO', actualScrapKg: 2.4,
    massBalance: { reconciled: true, inputKg: 250, goodOutputKg: 200, scrapKg: 2.4, remainingKg: 47.6 },
  };
}

function adapterFor(runId, fixture, state = {}) {
  const model = baseReadModel(runId, fixture);
  const outcome = validOutcome(runId, fixture, model);
  let actionCount = 0;
  return {
    state,
    calls: () => actionCount,
    async readSafetyEvidence() { return state.safety || safetyEvidence(); },
    async readScenarioSnapshot() { return model; },
    async performAllowedUiAction() { actionCount += 1; return { accepted: true }; },
    async readPersistedOutcome() { return outcome; },
  };
}

test('fixture manifests are versioned TEST_ONLY and use isolated per-run identities', () => {
  const run06 = buildFixtureManifest('RUN-06', 'attempt-20261214-01');
  const run07 = buildFixtureManifest('RUN-07', 'attempt-20261214-01');
  assert.equal(run06.contractVersion, CONTRACT_VERSION);
  assert.equal(run06.fixtureClass, 'TEST_ONLY');
  assert.equal(run06.databaseFixtureDml, false);
  assert.equal(run06.identityNamespace.mixtureQr, 'TF-RUN-06-attempt-20261214-01-MIX-1');
  assert.notEqual(run06.fixtureId, run07.fixtureId);
  assert.notEqual(run06.identityNamespace.mixtureQr, buildFixtureManifest('RUN-06', 'attempt-20261214-02').identityNamespace.mixtureQr);
});

test('safety gate accepts the exact target, historical and sealed operational baselines, v3, 60 guards, ACL and HBA', () => {
  const result = validateSafetyEvidence(safetyEvidence(), INSTANCE_ID, INSTANT);
  assert.deepEqual(result, { valid: true, errors: [] });
});

test('safety gate fails closed on a changed fingerprint or one missing guard', () => {
  const bad = safetyEvidence({
    guards: { active: true, countBefore: 60, countAfter: 59 },
    fingerprintV3: { version: 'v3', before: DIGEST, after: 'b'.repeat(64) },
  });
  const result = validateSafetyEvidence(bad, INSTANCE_ID, INSTANT);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => /60 QA industrial guard/.test(error)));
  assert.ok(result.errors.some((error) => /Fingerprint v3/.test(error)));
});

test('scenario preflight validates per-run data and action permission without writing', () => {
  for (const runId of ['RUN-06', 'RUN-07', 'RUN-12']) {
    const fixture = buildFixtureManifest(runId, `read-${runId.toLowerCase()}`);
    const model = baseReadModel(runId, fixture);
    assert.deepEqual(validateReadModel(runId, fixture, model), { valid: true, errors: [] }, runId);
  }
  const blockedPtiFixture = buildFixtureManifest('RUN-08', 'read-run-08');
  const blockedPti = validateReadModel('RUN-08', blockedPtiFixture, baseReadModel('RUN-08', blockedPtiFixture));
  assert.equal(blockedPti.valid, false);
  assert.ok(blockedPti.errors.some((error) => /no PTI-change application route\/service contract exists/.test(error)));
  const fixture = buildFixtureManifest('RUN-06', 'read-bad-qr');
  const model = baseReadModel('RUN-06', fixture);
  model.queue.mixtureQr = 'another-run-qr';
  assert.equal(validateReadModel('RUN-06', fixture, model).valid, false);
});

test('RUN-12 cannot proceed without a real measured quantity and active approved reason/category', () => {
  const fixture = buildFixtureManifest('RUN-12', 'measured-scrap-01');
  const model = baseReadModel('RUN-12', fixture);
  model.measurement = { source: 'estimated', weightKg: 2.4 };
  model.scrapAuthorization.catalogActive = false;
  const result = validateReadModel('RUN-12', fixture, model);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => /scale, operator, device and timestamp/.test(error)));
  assert.ok(result.errors.some((error) => /existing, active and approved/.test(error)));
});

test('executor refuses before the UI action when the target/guard gate is incomplete', async () => {
  const fixture = buildFixtureManifest('RUN-06', 'blocked-guard-01');
  const adapter = adapterFor('RUN-06', fixture, { safety: safetyEvidence({ guards: { active: true, countBefore: 60, countAfter: 59 } }) });
  await assert.rejects(() => executeIndustrialRun({ runId: 'RUN-06', fixture, expectedInstanceId: INSTANCE_ID, adapter, now: INSTANT }), /Industrial write gate failed/);
  assert.equal(adapter.calls(), 0);
});

test('executor refuses database-capable adapters before calling any method', async () => {
  const fixture = buildFixtureManifest('RUN-06', 'blocked-dml-01');
  const adapter = adapterFor('RUN-06', fixture);
  adapter.query = async () => {};
  await assert.rejects(() => executeIndustrialRun({ runId: 'RUN-06', fixture, expectedInstanceId: INSTANCE_ID, adapter, now: INSTANT }), /direct database access is prohibited/);
  assert.equal(adapter.calls(), 0);
});

test('each run outcome must reconcile persisted event count, genealogy and mass balance', () => {
  const run07Fixture = buildFixtureManifest('RUN-07', 'bad-changeover-01');
  const run07Model = baseReadModel('RUN-07', run07Fixture);
  const run07Outcome = validOutcome('RUN-07', run07Fixture, run07Model);
  assert.equal(validatePersistedOutcome('RUN-07', run07Fixture, run07Model, run07Outcome).valid, true);
  run07Outcome.massBalance.scrapKg += 1;
  assert.equal(validatePersistedOutcome('RUN-07', run07Fixture, run07Model, run07Outcome).valid, false);

  const fixture = buildFixtureManifest('RUN-12', 'bad-balance-01');
  const model = baseReadModel('RUN-12', fixture);
  const outcome = validOutcome('RUN-12', fixture, model);
  outcome.scrapEventCount = 2;
  outcome.massBalance.goodOutputKg = 204;
  const result = validatePersistedOutcome('RUN-12', fixture, model, outcome);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => /exactly the measured scrap once/.test(error)));
});

test('offline UI adapters exercise each supported fail-closed runner without database access', async () => {
  for (const runId of ['RUN-06', 'RUN-07', 'RUN-12']) {
    const fixture = buildFixtureManifest(runId, `adapter-${runId.toLowerCase()}`);
    const adapter = adapterFor(runId, fixture);
    const result = await executeIndustrialRun({ runId, fixture, expectedInstanceId: INSTANCE_ID, adapter, now: INSTANT });
    assert.deepEqual(result, { recordType: 'RUN_EXECUTION_OBSERVATION', runId, fixtureId: fixture.fixtureId, executed: true, passed: true });
    assert.equal(adapter.calls(), 1, runId);
  }
});

test('RUN-08 refuses to mutate while no existing PTI-change route/service contract is present', async () => {
  const fixture = buildFixtureManifest('RUN-08', 'adapter-run-08');
  const adapter = adapterFor('RUN-08', fixture);
  await assert.rejects(() => executeIndustrialRun({ runId: 'RUN-08', fixture, expectedInstanceId: INSTANCE_ID, adapter, now: INSTANT }), /no PTI-change application route\/service contract exists/);
  assert.equal(adapter.calls(), 0);
});
