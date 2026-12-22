'use strict';

const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const CONTRACT_VERSION = 'traceflow-industrial-fixtures/v1';
const HISTORICAL_BASELINE_SHA256 = '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d';
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const EXECUTION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

const RUN_CONTRACTS = Object.freeze({
  'RUN-06': Object.freeze({
    route: 'POST /queue/transfer-container',
    identities: Object.freeze(['mixtureQr']),
    requiredReadModel: Object.freeze(['shift', 'sourceExtruder', 'destinationExtruder', 'queue', 'traceability']),
  }),
  'RUN-07': Object.freeze({
    route: 'POST /queue/switch',
    identities: Object.freeze(['changeoverKey', 'initialMixtureQr', 'targetMixtureQr']),
    requiredReadModel: Object.freeze(['shift', 'initialFormula', 'targetFormula', 'production', 'changeoverInputs']),
  }),
  'RUN-08': Object.freeze({
    route: null,
    identities: Object.freeze(['mixtureQr', 'outputQr']),
    requiredReadModel: Object.freeze(['shift', 'mixture', 'ptiCompatibilityCases']),
  }),
  'RUN-12': Object.freeze({
    route: 'POST /scrap',
    identities: Object.freeze(['productionQr', 'scrapEventKey']),
    requiredReadModel: Object.freeze(['shift', 'production', 'scrapAuthorization', 'measurement']),
  }),
});

const FORBIDDEN_ADAPTER_METHODS = Object.freeze([
  'query', 'executeSql', 'runSql', 'insert', 'update', 'delete', 'truncate', 'sequelize', 'models',
]);

function makeFixtureIdentity(runId, executionKey) {
  if (!RUN_CONTRACTS[runId]) throw new TypeError('Only RUN-06, RUN-07, RUN-08 and RUN-12 are supported by this executor.');
  const key = String(executionKey || '');
  if (!EXECUTION_KEY_PATTERN.test(key)) throw new TypeError('A unique safe execution key is required.');
  return `TF-${runId}-${key}`;
}

function buildFixtureManifest(runId, executionKey) {
  const fixtureId = makeFixtureIdentity(runId, executionKey);
  const ids = {
    'RUN-06': { mixtureQr: `${fixtureId}-MIX-1` },
    'RUN-07': {
      changeoverKey: `${fixtureId}-CHANGE-1`,
      initialMixtureQr: `${fixtureId}-MIX-1`,
      targetMixtureQr: `${fixtureId}-MIX-2`,
    },
    'RUN-08': { mixtureQr: `${fixtureId}-MIX-1`, outputQr: `${fixtureId}-PTI-OUT-1` },
    'RUN-12': { productionQr: `${fixtureId}-PROD-1`, scrapEventKey: `${fixtureId}-SCRAP-1` },
  }[runId];
  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    runId,
    executionKey,
    fixtureId,
    fixtureClass: 'TEST_ONLY',
    identityNamespace: Object.freeze(ids),
    masterDataWrites: false,
    databaseFixtureDml: false,
  });
}

function assertFixtureManifest(fixture, runId) {
  if (!fixture || fixture.contractVersion !== CONTRACT_VERSION || fixture.runId !== runId || fixture.fixtureClass !== 'TEST_ONLY' ||
      fixture.masterDataWrites !== false || fixture.databaseFixtureDml !== false) {
    throw new Error('Fixture is not a versioned, TEST_ONLY manifest with DML and Master Data writes disabled.');
  }
  const expected = buildFixtureManifest(runId, fixture.executionKey);
  if (fixture.fixtureId !== expected.fixtureId || JSON.stringify(fixture.identityNamespace) !== JSON.stringify(expected.identityNamespace)) {
    throw new Error('Fixture identities do not match their run-scoped execution key.');
  }
  return expected;
}

function validateSafetyEvidence(evidence, expectedInstanceId, now = new Date()) {
  const errors = [];
  if (!evidence || typeof evidence !== 'object') return { valid: false, errors: ['Safety evidence is missing.'] };
  if (!UUID_PATTERN.test(String(expectedInstanceId || ''))) errors.push('Expected industrial QA instance ID is invalid.');
  const target = evidence.target;
  const expectedTarget = { ...TARGET_IDENTITY, instanceId: expectedInstanceId };
  if (!target || Object.entries(expectedTarget).some(([key, value]) => target[key] !== value)) {
    errors.push('Safety evidence is not bound to the exact authorized industrial QA instance.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || !Number.isFinite(Date.parse(evidence.checkedAt)) ||
      Math.abs(now.getTime() - Date.parse(evidence.checkedAt)) > 60_000) {
    errors.push('Safety evidence must be fresh (60 seconds or less) and use an injected valid clock.');
  }

  const guards = evidence.guards;
  if (!guards || guards.active !== true || guards.countBefore !== 60 || guards.countAfter !== 60) {
    errors.push('All 60 QA industrial guard triggers must be active before and after the operation.');
  }
  const baseline = evidence.baseline;
  if (!baseline || baseline.historicalPreserved !== true || baseline.historicalRowCount !== 187 ||
      baseline.historicalSha256 !== HISTORICAL_BASELINE_SHA256 || baseline.protectedTableContractVerified !== true ||
      baseline.operationalSealStatus !== 'SEALED' || !baseline.operationalSealId) {
    errors.push('The original historical baseline and a separately sealed operational baseline must be verified.');
  }
  const fp = evidence.fingerprintV3;
  if (!fp || fp.version !== 'v3' || !SHA256_PATTERN.test(String(fp.before || '')) || fp.before !== fp.after) {
    errors.push('Fingerprint v3 must be verified before and after with identical digests.');
  }

  const acl = evidence.runtimeAcl;
  if (!acl || acl.verified !== true || acl.database !== TARGET_IDENTITY.database ||
      acl.role !== TARGET_IDENTITY.runtimeRole || acl.leastPrivilege !== true || acl.superuser !== false ||
      acl.createdb !== false || acl.createrole !== false || acl.masterDataWriteAllowed !== false ||
      acl.effectivePermissionVerified !== true) {
    errors.push('Runtime ACL is not independently verified as least-privilege for this target.');
  }
  const hba = evidence.hba;
  if (!hba || hba.verified !== true || hba.otherDatabasesRejected !== true || hba.remoteTlsRequired !== true ||
      hba.loopbackOnly !== true) {
    errors.push('Effective HBA policy must admit only the approved loopback QA path and reject other targets.');
  }
  return { valid: errors.length === 0, errors };
}

function validateReadModel(runId, fixture, model) {
  const errors = [];
  const contract = RUN_CONTRACTS[runId];
  if (!model || typeof model !== 'object') return { valid: false, errors: ['Run read model is missing.'] };
  if (model.testOnly !== true || model.fixtureId !== fixture.fixtureId || model.identityCollision === true || model.fixtureIdentitiesUnused !== true) {
    errors.push('Fixture ownership, TEST_ONLY provenance or collision-free identities were not proven.');
  }
  for (const field of contract.requiredReadModel) {
    if (!Object.prototype.hasOwnProperty.call(model, field) || model[field] == null) errors.push(`Required read-only field is missing: ${field}.`);
  }
  if (!contract.route) {
    errors.push('RUN-08 is blocked: no PTI-change application route/service contract exists in the inspected backend; no substitute operation is inferred.');
  } else if (!Array.isArray(model.allowedActions) || !model.actionContract || model.actionContract.verified !== true ||
      model.actionContract.route !== contract.route || typeof model.actionContract.allowedAction !== 'string' ||
      !model.allowedActions.includes(model.actionContract.allowedAction)) {
    errors.push(`A live backend allowed_actions entry bound to ${contract.route} is required.`);
  }
  if (model.shift?.status !== 'ABIERTO' || !Number.isInteger(Number(model.shift?.id)) || Number(model.shift.id) <= 0) {
    errors.push('A persisted open shift session is required.');
  }

  if (runId === 'RUN-06') {
    const { sourceExtruder, destinationExtruder, queue, traceability } = model;
    if (!sourceExtruder?.active || !destinationExtruder?.active || Number(sourceExtruder.id) === Number(destinationExtruder.id) ||
        !sourceExtruder?.authorized || !destinationExtruder?.authorized) errors.push('RUN-06 requires two distinct active, authorized extruders.');
    if (queue?.status !== 'EN_ESPERA' || String(queue?.mixtureQr || '').toUpperCase() !== fixture.identityNamespace.mixtureQr.toUpperCase() ||
        Number(queue?.extruderId) !== Number(sourceExtruder?.id) || Number(queue?.productionCount) !== 0 || Number(queue?.loadEventCount) !== 0 ||
        !Number.isFinite(Number(queue?.balanceKg)) || Number(queue.balanceKg) <= 0) {
      errors.push('RUN-06 requires one unused queued TEST_ONLY mixture with a positive verified balance.');
    }
    if (traceability?.preparedMix === true && traceability?.linkedToPreparation === true) {
      // Required positive proof; a boolean-only placeholder cannot establish linkage.
      if (!Number.isInteger(Number(traceability.preparationId)) || Number(traceability.preparationId) <= 0) errors.push('RUN-06 preparation traceability reference is invalid.');
    } else errors.push('RUN-06 mixture must resolve to a prepared traceable item and preparation.');
  }

  if (runId === 'RUN-07') {
    const { initialFormula, targetFormula, production, changeoverInputs } = model;
    if (!initialFormula?.active || !targetFormula?.active || initialFormula?.testOnly !== true || targetFormula?.testOnly !== true ||
        Number(initialFormula.id) === Number(targetFormula.id) || initialFormula?.compatible !== true || targetFormula?.compatible !== true) {
      errors.push('RUN-07 requires two distinct, active TEST_ONLY formulas authorized for this extruder.');
    }
    if (production?.active !== true || !Number.isInteger(Number(production.queueId)) || Number(production.queueId) <= 0 ||
        Number(production.formulaId) !== Number(initialFormula?.id)) errors.push('RUN-07 must begin from a read-back active production queue for the initial formula.');
    if (changeoverInputs?.sourceSnapshotVerified !== true || changeoverInputs?.massBalanceInputsVerified !== true ||
        changeoverInputs?.requiredWeighingsSatisfied !== true) errors.push('RUN-07 changeover measurements and mass-balance inputs must be verified; no default quantities are allowed.');
  }

  if (runId === 'RUN-08') {
    const { mixture, ptiCompatibilityCases } = model;
    if (mixture?.active !== true || mixture?.testOnly !== true || mixture?.qr !== fixture.identityNamespace.mixtureQr ||
        !Number.isFinite(Number(mixture?.quantityKg)) || Number(mixture.quantityKg) <= 0) errors.push('RUN-08 requires a positive-balance TEST_ONLY mixture with exact fixture identity.');
    if (!Array.isArray(ptiCompatibilityCases) || ptiCompatibilityCases.length < 2 ||
        !ptiCompatibilityCases.some((entry) => entry?.compatibility === 'COMPATIBLE') ||
        !ptiCompatibilityCases.some((entry) => entry?.compatibility === 'INCOMPATIBLE') ||
        ptiCompatibilityCases.some((entry) => !entry?.existingCatalogReference || entry?.catalogActive !== true || entry?.contractEvidenceVerified !== true)) {
      errors.push('RUN-08 needs existing active PTI references with verified positive and negative compatibility evidence; no Master Data may be invented.');
    }
    if (!String(fixture.identityNamespace.outputQr || '').startsWith(`${fixture.fixtureId}-`)) errors.push('RUN-08 output QR must be uniquely scoped to this TEST_ONLY fixture.');
  }

  if (runId === 'RUN-12') {
    const { production, scrapAuthorization, measurement } = model;
    if (production?.active !== true || production?.testOnly !== true || production?.qr !== fixture.identityNamespace.productionQr ||
        !Number.isFinite(Number(production?.availableKg)) || Number(production.availableKg) <= 0) errors.push('RUN-12 requires a positive-balance TEST_ONLY production source.');
    if (scrapAuthorization?.approved !== true || !scrapAuthorization?.categoryId || !scrapAuthorization?.reasonId ||
        scrapAuthorization?.catalogActive !== true) errors.push('RUN-12 scrap category and reason must be existing, active and approved.');
    if (!measurement || measurement.source !== 'verified-scale' || !Number.isFinite(Number(measurement.weightKg)) ||
        Number(measurement.weightKg) <= 0 || !measurement.measuredAt || !measurement.operatorId || !measurement.deviceReference) {
      errors.push('RUN-12 requires a positive measured quantity with scale, operator, device and timestamp evidence.');
    }
  }
  return { valid: errors.length === 0, errors };
}

function validatePersistedOutcome(runId, fixture, before, outcome) {
  const errors = [];
  if (!outcome || outcome.persisted !== true || outcome.testOnly !== true || outcome.fixtureId !== fixture.fixtureId) {
    return { valid: false, errors: ['Persisted outcome is not bound to this TEST_ONLY fixture.'] };
  }
  if (runId === 'RUN-06') {
    const initial = before.queue;
    if (Number(outcome.transferEventCount) !== 1 || outcome.transferEventType !== 'TRASLADO_MEZCLA_EXTRUSORA' ||
        Number(outcome.queueId) !== Number(initial.id) || Number(outcome.fromExtruderId) !== Number(initial.extruderId) ||
        Number(outcome.toExtruderId) !== Number(before.destinationExtruder.id) ||
        Number(outcome.balanceBeforeKg) !== Number(initial.balanceKg) || Number(outcome.balanceAfterKg) !== Number(initial.balanceKg) ||
        outcome.mixtureQr !== fixture.identityNamespace.mixtureQr) errors.push('RUN-06 transfer event, destination custody or unchanged balance did not reconcile.');
  }
  if (runId === 'RUN-07') {
    const beforeBalance = outcome.massBalance;
    if (outcome.changeoverPersisted !== true || Number(outcome.changeoverEventCount) !== 1 ||
        Number(outcome.initialFormulaId) !== Number(before.initialFormula.id) || Number(outcome.targetFormulaId) !== Number(before.targetFormula.id) ||
        beforeBalance?.reconciled !== true || ![beforeBalance.inputKg, beforeBalance.goodOutputKg, beforeBalance.scrapKg, beforeBalance.remainingKg].every((value) => Number.isFinite(Number(value)) && Number(value) >= 0) ||
        Math.abs(Number(beforeBalance.inputKg) - Number(beforeBalance.goodOutputKg) - Number(beforeBalance.scrapKg) - Number(beforeBalance.remainingKg)) > 0.001) {
      errors.push('RUN-07 changeover persistence or measured mass balance did not reconcile.');
    }
  }
  if (runId === 'RUN-08') {
    if (outcome.compatibilityDecision !== 'COMPATIBLE' && outcome.compatibilityDecision !== 'INCOMPATIBLE') errors.push('RUN-08 has no persisted compatibility decision.');
    if (!outcome.outputQr || outcome.outputQr !== fixture.identityNamespace.outputQr || Number(outcome.traceabilityLinkCount) !== (outcome.compatibilityDecision === 'COMPATIBLE' ? 1 : 0)) {
      errors.push('RUN-08 output identity or genealogy does not match the persisted compatibility decision.');
    }
    if (Number(outcome.quantityBeforeKg) !== Number(before.mixture.quantityKg) || Number(outcome.quantityAfterKg) !== Number(before.mixture.quantityKg)) {
      errors.push('RUN-08 PTI decision must not create an unmeasured quantity change.');
    }
  }
  if (runId === 'RUN-12') {
    const balance = outcome.massBalance;
    if (Number(outcome.scrapEventCount) !== 1 || outcome.measurementMethod !== 'PESAJE_DIRECTO' ||
        Number(outcome.actualScrapKg) !== Number(before.measurement.weightKg) || balance?.reconciled !== true ||
        ![balance.inputKg, balance.goodOutputKg, balance.scrapKg, balance.remainingKg].every((value) => Number.isFinite(Number(value)) && Number(value) >= 0) ||
        Math.abs(Number(balance.inputKg) - Number(balance.goodOutputKg) - Number(balance.scrapKg) - Number(balance.remainingKg)) > 0.001) {
      errors.push('RUN-12 must persist exactly the measured scrap once and reconcile its source balance.');
    }
  }
  return { valid: errors.length === 0, errors };
}

function assertAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('A real application UI adapter is required.');
  for (const key of Object.keys(adapter)) {
    if (FORBIDDEN_ADAPTER_METHODS.includes(key) || /sql|sequelize|model/i.test(key)) {
      throw new TypeError('Industrial executor accepts application/UI adapters only; direct database access is prohibited.');
    }
  }
  for (const method of ['readSafetyEvidence', 'readScenarioSnapshot', 'performAllowedUiAction', 'readPersistedOutcome']) {
    if (typeof adapter[method] !== 'function') throw new TypeError(`UI adapter must provide ${method}().`);
  }
}

async function executeIndustrialRun({ runId, fixture, expectedInstanceId, adapter, now = () => new Date() } = {}) {
  assertFixtureManifest(fixture, runId);
  assertAdapter(adapter);
  const contract = RUN_CONTRACTS[runId];
  const beforeSafety = await adapter.readSafetyEvidence({ runId, fixture });
  const beforeClock = typeof now === 'function' ? now() : now;
  const beforeSafetyCheck = validateSafetyEvidence(beforeSafety, expectedInstanceId, beforeClock);
  if (!beforeSafetyCheck.valid) throw new Error(`Industrial write gate failed: ${beforeSafetyCheck.errors.join(' ')}`);

  const before = await adapter.readScenarioSnapshot({ runId, fixture });
  const preflight = validateReadModel(runId, fixture, before);
  if (!preflight.valid) throw new Error(`Industrial scenario preflight failed: ${preflight.errors.join(' ')}`);
  const allowedAction = before.actionContract.allowedAction;

  await adapter.performAllowedUiAction({
    runId,
    fixture,
    route: contract.route,
    allowedAction,
    readOnlySnapshot: before,
  });

  const outcome = await adapter.readPersistedOutcome({ runId, fixture });
  const resultCheck = validatePersistedOutcome(runId, fixture, before, outcome);
  const afterSafety = await adapter.readSafetyEvidence({ runId, fixture });
  const afterClock = typeof now === 'function' ? now() : now;
  const afterSafetyCheck = validateSafetyEvidence(afterSafety, expectedInstanceId, afterClock);
  if (!afterSafetyCheck.valid) throw new Error(`Post-run integrity gate failed: ${afterSafetyCheck.errors.join(' ')}`);
  if (beforeSafety.fingerprintV3.before !== afterSafety.fingerprintV3.before) throw new Error('Protected fingerprint v3 changed during the industrial run.');
  if (!resultCheck.valid) throw new Error(`Industrial persisted outcome failed reconciliation: ${resultCheck.errors.join(' ')}`);
  return Object.freeze({ recordType: 'RUN_EXECUTION_OBSERVATION', runId, fixtureId: fixture.fixtureId, executed: true, passed: true });
}

module.exports = {
  CONTRACT_VERSION,
  HISTORICAL_BASELINE_SHA256,
  RUN_CONTRACTS,
  makeFixtureIdentity,
  buildFixtureManifest,
  validateSafetyEvidence,
  validateReadModel,
  validatePersistedOutcome,
  executeIndustrialRun,
};
