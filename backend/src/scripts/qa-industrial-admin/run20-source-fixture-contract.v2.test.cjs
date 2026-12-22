'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const contract = require('./run20-source-fixture-contract.v2.cjs');
const scenarioFixtures = require('./industrial-scenario-fixtures.v1.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const instanceId = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const v7FileSha = 'b'.repeat(64);
function snapshot(version, total, globalSha) {
  const counts = Array.from({ length: MASTER_DATA_TABLES.length }, (_, i) => i === 0 ? total - MASTER_DATA_TABLES.length + 1 : 1);
  return { fingerprintVersion: version, masterTablesEvaluated: MASTER_DATA_TABLES.length, totalMasterRows: total,
    globalMasterDataSha256: globalSha, tables: MASTER_DATA_TABLES.map((table, i) => ({ table: table.table,
      rowCount: counts[i], sha256: 'a'.repeat(64), rowHashes: Array.from({ length: counts[i] }, () => 'c'.repeat(64)) })) };
}
function makeParent() {
  const historicBefore = snapshot(2, contract.V8_TRANSITION_SNAPSHOT.beforeRowCount, '1'.repeat(64));
  const historicAfter = snapshot(2, contract.V8_TRANSITION_SNAPSHOT.afterRowCount, '2'.repeat(64));
  const operationalBefore = snapshot(3, contract.V8_TRANSITION_SNAPSHOT.beforeRowCount, '3'.repeat(64));
  const operationalAfter = snapshot(3, contract.V8_OPERATIONAL.rowCount, contract.V8_OPERATIONAL.sha256);
  const v7 = { fileSha256: v7FileSha, document: { version: 7 } };
  const document = v3.sealExtension({ format: 'traceflow-run12-fixture-extension', version: 8, status: 'SEALED',
    parentFileSha256: v7FileSha, target: { ...TARGET_IDENTITY, instanceId },
    before: { historicalV2: historicBefore, operationalV3: operationalBefore },
    after: { historicalV2: historicAfter, operationalV3: operationalAfter },
    catalog: { formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', ptiCode: 'TEST_ONLY_V8_PTI_0123456789AB' },
    inserted: { formulas: [{ id: 801, code: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', is_active: true }],
      pti_products: [{ id: 802, code: 'TEST_ONLY_V8_PTI_0123456789AB', formula_id: 801, is_active: true }] },
    guards: { before: 60, after: 60 }, transaction: { isolation: 'SERIALIZABLE', insertOnly: true, existingRowsChanged: false } });
  return { fileSha256: contract.V8_PARENT_FILE_SHA256, document, parent: v7 };
}
function pinnedBaseline() {
  const baseline = snapshot(2, contract.HISTORICAL.rowCount, contract.HISTORICAL.sha256);
  baseline.database = TARGET_IDENTITY.database;
  return { baseline, fileSha256: require('../master-data-fingerprint').HISTORICAL_BASELINE_REFERENCE.fileSha256 };
}
const liveReadback = { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', ...TARGET_IDENTITY, instanceId,
  operationalFingerprint: contract.V8_OPERATIONAL.sha256, fingerprintMatchesParent: true,
  historicalRowCount: contract.HISTORICAL.rowCount, historicalSha256: contract.HISTORICAL.sha256,
  guardsActive: true, guardCount: 60, activeLaminadoSpecificationCount: 0, activeQueueOrMachineWritesAllowed: false,
  machineQueueSnapshot: { readOnly: true, writesAllowed: false, noWritesPlanned: true, sha256: 'd'.repeat(64) },
  machineQueueSnapshotAfter: { sha256: 'd'.repeat(64) } };

test('RUN-20 v2 derives a deterministic TEST_ONLY plan from the exact sealed V8 parent', () => {
  const parent = makeParent();
  const a = contract.buildPlan(parent, liveReadback, pinnedBaseline()), b = contract.buildPlan(parent, liveReadback, pinnedBaseline());
  assert.equal(contract.assertPlan(a), true);
  assert.equal(a.planSha256, b.planSha256);
  assert.equal(a.parentV8FileSha256, contract.V8_PARENT_FILE_SHA256);
  assert.equal(a.operationalFingerprint.rowCount, 2216);
  assert.equal(a.operationalFingerprint.sha256, '4c717f04a7e6e2a46d001812a7a23a401b185a90a10a2224f5fd98d1a2cb53bc');
  assert.deepEqual(a.v8TransitionSnapshots, { historicalBeforeRows: 2204, historicalAfterRows: 2216,
    operationalBeforeRows: 2204, operationalAfterRows: 2216, finalOperationalSha256: contract.V8_OPERATIONAL.sha256 });
  assert.equal(a.historicalBaseline.rowCount, 187);
  assert.equal(a.historicalBaseline.sha256, contract.HISTORICAL.sha256);
  assert.equal(a.fixtureValues.sourcePti.formulaRef, parent.document.catalog.formulaCode);
  assert.equal(a.fixtureValues.sourcePti.parentPtiCodeRef, parent.document.catalog.ptiCode);
  assert.equal(a.status, 'PLAN_ONLY_NOT_EXECUTED');
  assert.equal(a.databaseWrites, false);
  assert.equal(a.sourceRollMode, 'TEST_ONLY_SYNTHETIC_FIXTURE_NO_SOURCE_OPERATIONAL_ROLL');
  assert.match(a.syntheticMeasurementProvenance, /NOT A PHYSICAL SCALE READING/);
  assert.equal(a.fixtureValues.sourceRoll.weightKg + a.fixtureValues.recipeWip.initialKg,
    a.fixtureValues.outputs.reduce((sum, output) => sum + output.weightKg, 0));
  assert.ok(a.requiredEvidence.some((item) => item.includes('Corte pickup')));
  assert.ok(a.requiredEvidence.some((item) => item.includes('Laminado persisted')));
  assert.ok(a.forbiddenTables.includes('extruder_queues'));
});

test('RUN-20 v2 rejects a v3 parent, wrong V8 file seal, stale operational fingerprint and baseline/guard mismatch', () => {
  const v8 = makeParent();
  assert.throws(() => contract.buildPlan({ ...v8, document: { ...v8.document, version: 3 } }, liveReadback, pinnedBaseline()), { code: 'RUN20_V8_PARENT_INVALID' });
  assert.throws(() => contract.buildPlan({ ...v8, fileSha256: 'e'.repeat(64) }, liveReadback, pinnedBaseline()), { code: 'RUN20_V8_PARENT_INVALID' });
  for (const delta of [
    { operationalFingerprint: 'e'.repeat(64) }, { fingerprintMatchesParent: false },
    { historicalRowCount: 188 }, { historicalSha256: 'f'.repeat(64) }, { guardsActive: false }, { guardCount: 59 },
    { activeLaminadoSpecificationCount: 1 },
    { machineQueueSnapshotAfter: { sha256: 'e'.repeat(64) } },
  ]) assert.throws(() => contract.buildPlan(v8, { ...liveReadback, ...delta }, pinnedBaseline()), { code: 'RUN20_LIVE_READBACK_INVALID' });
});

test('RUN-20 v2 requires every live target identity field to match the sealed V8 target', () => {
  const parent = makeParent();
  for (const delta of [{ profile: 'local' }, { database: 'sistema_enterprise' }, { host: '10.0.0.1' }, { port: 5433 },
    { runtimeRole: 'other' }, { owner: 'other' }, { marker: 'wrong' }]) {
    assert.throws(() => contract.buildPlan(parent, { ...liveReadback, ...delta }, pinnedBaseline()), { code: 'RUN20_LIVE_READBACK_INVALID' });
  }
  assert.throws(() => contract.buildPlan(parent, { ...liveReadback, instanceId: '00000000-0000-4000-8000-000000000000' }, pinnedBaseline()),
    { code: 'RUN20_V8_PARENT_INVALID' });
});

test('RUN-20 v2 cannot claim execution PASS and never allows synthetic scale-like routing fields', () => {
  const parent = makeParent();
  const plan = contract.buildPlan(parent, liveReadback, pinnedBaseline());
  assert.throws(() => contract.assertPlan({ ...plan, certification: 'PASS' }), { code: 'RUN20_PLAN_CONTRACT_INVALID' });
  assert.ok(!Object.hasOwn(contract.SOURCE_FIXTURE_INSERTS, 'viajero_routing_logs'));
  assert.ok(!Object.hasOwn(contract.SOURCE_FIXTURE_INSERTS, 'traceability_movements'));
  assert.ok(!Object.hasOwn(contract.SOURCE_FIXTURE_INSERTS, 'extruder_queues'));
});

test('RUN-20 v2 separates the pinned 187-row baseline from V8 2,204-to-2,216 snapshots and rejects unpinned baselines', () => {
  const parent = makeParent();
  const pin = pinnedBaseline();
  assert.throws(() => contract.buildPlan(parent, liveReadback, { ...pin, fileSha256: 'f'.repeat(64) }),
    { code: 'RUN20_HISTORICAL_BASELINE_INVALID' });
  const changedBaseline = structuredClone(pin);
  changedBaseline.baseline.totalMasterRows = 2204;
  assert.throws(() => contract.buildPlan(parent, liveReadback, changedBaseline),
    { code: 'RUN20_HISTORICAL_BASELINE_INVALID' });
  assert.throws(() => contract.buildPlan(parent, liveReadback), { code: 'RUN20_HISTORICAL_BASELINE_INVALID' });
});

test('RUN-20 v2 requires explicit synthetic provenance for every weight-bearing fixture value', () => {
  const parent = makeParent();
  const plan = contract.buildPlan(parent, liveReadback, pinnedBaseline());
  const mutated = structuredClone(plan.fixtureValues);
  mutated.outputs[0].measurementProvenance = 'BASCULA';
  assert.ok(scenarioFixtures.validateRunInput('RUN-20', mutated).some((issue) => issue.includes('synthetic measurements')));
  mutated.sourcePti.weightProvenance = 'BASCULA';
  assert.ok(scenarioFixtures.validateRunInput('RUN-20', mutated).some((issue) => issue.includes('source PTI')));
  assert.equal(plan.fixtureValues.sourceRoll.measurementSource, contract.WEIGHT_PROVENANCE);
  assert.equal(plan.fixtureValues.sourcePti.weightProvenance, contract.WEIGHT_PROVENANCE);
  assert.equal(plan.fixtureValues.specification.materials[0].quantitySource, contract.WEIGHT_PROVENANCE);
  assert.equal(plan.fixtureValues.recipeWip.quantitySource, contract.WEIGHT_PROVENANCE);
  assert.ok(plan.fixtureValues.outputs.every((row) => row.measurementProvenance === contract.WEIGHT_PROVENANCE));
});
