'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const fixtureContracts = require('./industrial-scenario-fixtures.v1.cjs');

const RUNS = ['RUN-11', 'RUN-13', 'RUN-14', 'RUN-17', 'RUN-20'];

test('versioned fixture identities are unique by run and stable execution key', () => {
  for (const runId of RUNS) {
    const identity = fixtureContracts.buildFixtureIdentity(runId, 'EXEC-ALPHA');
    assert.equal(identity.fixtureId, `TF-${runId}-EXEC-ALPHA`);
    assert.equal(identity.namespace, `TEST_ONLY:${identity.fixtureId}`);
  }
  assert.throws(() => fixtureContracts.buildFixtureIdentity('RUN-18', 'EXEC-ALPHA'), /Only RUN-11\/13\/14\/17\/20/);
  assert.throws(() => fixtureContracts.buildFixtureIdentity('RUN-11', 'contains secret spaces'), /non-secret/);
});

test('the deterministic builder creates plan-only TEST_ONLY fixtures for RUN-11/13/17/20', () => {
  for (const runId of ['RUN-11', 'RUN-13', 'RUN-17', 'RUN-20']) {
    const input = fixtureContracts.buildSyntheticFixtureInput(runId, 'EXEC-VALUES');
    const plan = fixtureContracts.buildFixturePlan(runId, 'EXEC-VALUES', input);
    assert.equal(plan.status, 'READY_FOR_TARGET_PREFLIGHT');
    assert.equal(plan.testOnly, true);
    assert.equal(plan.fixturePersisted, false);
    assert.equal(plan.mode, 'PLAN_ONLY');
    assert.equal(plan.databaseWrites, false);
    assert.equal(plan.fixtureValues, input);
    assert.deepEqual(plan.blockers, []);
  }
});

test('RUN-11 values exercise the current no-package partial scan contract without inferring persisted balances', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-11', 'EXEC-11');
  const partial = input.partialConsumption;
  assert.equal(partial.requestedQuantity, 10);
  assert.equal(partial.initialFulfilledQuantity, 0);
  assert.equal(partial.availableLotQuantity, 3);
  assert.equal(partial.expectedConsumedQuantity, 3);
  assert.equal(partial.expectedLotBalance, 0);
  assert.equal(partial.expectedFulfilledQuantity, 3);
  assert.equal(partial.expectedOrderPendingQuantity, 7);
  assert.equal(input.operationRef, 'POST /api/warehouse/consumption-orders/:uuid/scan-item');

  const inconsistent = structuredClone(input);
  inconsistent.partialConsumption.expectedOrderPendingQuantity = 6;
  const plan = fixtureContracts.buildFixturePlan('RUN-11', 'EXEC-11-BAD', inconsistent);
  assert.equal(plan.status, 'BLOCKED');
  assert.match(plan.blockers.join(' '), /persisted balances/);
});

test('RUN-13 contains a synthetic measurement and exact current POST /scrap payload shape', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-13', 'EXEC-13');
  assert.deepEqual(input.measurement, {
    testOnly: true,
    source: 'TEST_ONLY_SYNTHETIC',
    kind: 'MERMA',
    quantityKg: 0.25,
    measurementRef: fixtureContracts.fixtureRef(fixtureContracts.buildFixtureIdentity('RUN-13', 'EXEC-13'), 'synthetic-merma-observation'),
  });
  assert.equal(input.sourceMix.initialBalanceKg, 10);
  assert.equal(input.sourceMix.expectedBalanceKg, 9.75);
  assert.equal(input.servicePayload.actual_weight_kg, 0.25);
  assert.equal(input.servicePayload.estimated_weight_kg, null);
  assert.equal(input.operationRef, 'POST /api/extrusion/scrap');

  const invalid = structuredClone(input);
  invalid.measurement.source = 'SCALE';
  const plan = fixtureContracts.buildFixturePlan('RUN-13', 'EXEC-13-BAD', invalid);
  assert.equal(plan.status, 'BLOCKED');
  assert.match(plan.blockers.join(' '), /not physical weighing evidence/);
});

test('RUN-14 remains blocked because the reprocess service has no mounted route', () => {
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const serviceFile = readFileSync(path.join(root, 'backend/src/modules/scrap/scrap.service.js'), 'utf8');
  const routesFile = readFileSync(path.join(root, 'backend/src/modules/scrap/scrap.routes.js'), 'utf8');
  assert.match(serviceFile, /async\s+reprocessScrap\s*\(/);
  assert.doesNotMatch(routesFile, /router\.(?:post|put|patch)\s*\(\s*['"][^'"]*reprocess/i);

  const plan = fixtureContracts.buildFixturePlan('RUN-14', 'EXEC-14');
  assert.equal(plan.status, 'BLOCKED');
  assert.match(plan.blockers.join(' '), /has reprocessScrap, but scrap\.routes\.js mounts no reprocess API endpoint/);
});

test('RUN-17 TEST_ONLY PTI/BOM fixture fails through the current exact compatibility guard', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-17', 'EXEC-17');
  assert.equal(input.bom.ptiProductCodes.includes(input.compatiblePti.code), true);
  assert.equal(input.bom.ptiProductCodes.includes(input.scannedPti.code), false);
  assert.equal(input.compatibilityProjection.notDatabaseIds, true);
  assert.equal(input.compatibilityProjection.expectedErrorCode, 'PTI_NOT_IN_SELECTED_BOM');
  assert.equal(fixtureContracts.buildFixturePlan('RUN-17', 'EXEC-17', input).status, 'READY_FOR_TARGET_PREFLIGHT');

  const compatible = structuredClone(input);
  compatible.bom.ptiProductCodes.push(compatible.scannedPti.code);
  const plan = fixtureContracts.buildFixturePlan('RUN-17', 'EXEC-17-COMPATIBLE', compatible);
  assert.equal(plan.status, 'BLOCKED');
  assert.match(plan.blockers.join(' '), /excluding the scanned PTI/);
});

test('RUN-20 TEST_ONLY Laminado fixture conforms to existing 1:N, virgin QR and meter balance rules', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-20', 'EXEC-20');
  const readyPlan = fixtureContracts.buildFixturePlan('RUN-20', 'EXEC-20', input);
  assert.equal(input.specification.maxOutputsPerInput, 2);
  assert.equal(input.sourceRoll.bomRef, input.inputBom.code);
  assert.equal(input.specification.allowedBomRef, input.inputBom.code);
  assert.equal(input.sourcePti.formulaRef, 'PARENT_V8.RUN12.formula.code');
  assert.equal(input.sourceRoll.measurementSource, 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING');
  assert.equal(input.sourcePti.weightProvenance, 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING');
  assert.equal(input.specification.materials[0].quantitySource, 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING');
  assert.equal(input.recipeWip.quantitySource, 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING');
  assert.ok(input.inputBom.code.length <= fixtureContracts.RUN20_COLUMN_LIMITS.productionBomCode);
  assert.ok(input.specification.code.length <= fixtureContracts.RUN20_COLUMN_LIMITS.laminatedSpecificationCode);
  assert.ok(input.specification.outputPtiCode.length <= fixtureContracts.RUN20_COLUMN_LIMITS.laminatedOutputPtiCode);
  assert.deepEqual(input.sourceRoll.route, ['TELARES', 'LAMINADO']);
  assert.equal(input.outputs.reduce((sum, output) => sum + output.metersOut, 0) + input.scrapMeters, input.sourceRoll.meters);
  assert.equal(input.specification.materials[0].quantity, 0.15);
  assert.equal(input.recipeWip.initialKg, 0.15);
  assert.equal(input.recipeWip.expectedRemainingKg, 0);
  assert.equal(input.outputs.reduce((sum, output) => sum + output.weightKg, 0) + input.scrapWeightKg,
    input.sourceRoll.weightKg + input.recipeWip.initialKg);
  assert.equal(new Set(input.outputs.map((output) => output.qrRef)).size, 2);
  assert.equal(input.outputs.every((output) => output.measurementSource === 'TEST_ONLY_SYNTHETIC'), true);
  assert.equal(input.outputs.every((output) => output.measurementProvenance === 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING'), true);
  assert.equal(readyPlan.status, 'READY_FOR_TARGET_PREFLIGHT');

  const invalid = structuredClone(input);
  invalid.outputs[1].metersOut = 39.97;
  const badPlan = fixtureContracts.buildFixturePlan('RUN-20', 'EXEC-20-BAD', invalid);
  assert.equal(badPlan.status, 'BLOCKED');
  assert.match(badPlan.blockers.join(' '), /PROCESS_METER_BALANCE/);
});

test('RUN-20 blocks production BOM and Laminado output PTI codes beyond varchar(50)', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-20', 'EXEC-20-COLUMN-LIMITS');
  const longBom = structuredClone(input);
  longBom.inputBom.code = 'B'.repeat(51);
  longBom.sourceRoll.bomRef = longBom.inputBom.code;
  longBom.specification.allowedBomRef = longBom.inputBom.code;
  const bomPlan = fixtureContracts.buildFixturePlan('RUN-20', 'EXEC-20-LONG-BOM', longBom);
  assert.equal(bomPlan.status, 'BLOCKED');
  assert.match(bomPlan.blockers.join(' '), /production_boms\.code=51\/50/);

  const longOutputPti = structuredClone(input);
  longOutputPti.specification.outputPtiCode = 'P'.repeat(51);
  const ptiPlan = fixtureContracts.buildFixturePlan('RUN-20', 'EXEC-20-LONG-PTI', longOutputPti);
  assert.equal(ptiPlan.status, 'BLOCKED');
  assert.match(ptiPlan.blockers.join(' '), /laminado_specifications\.output_pti_code=51\/50/);
});

test('RUN-20 synthetic mass balance includes the 0.150 kg coating recipe and remains plan-only', () => {
  const input = fixtureContracts.buildSyntheticFixtureInput('RUN-20', 'EXEC-20-MASS');
  const before = JSON.stringify(input);
  const plan = fixtureContracts.buildFixturePlan('RUN-20', 'EXEC-20-MASS', input);
  const recipeKg = input.specification.materials.reduce((sum, item) => sum + item.quantity, 0) *
    (input.outputs.reduce((sum, row) => sum + row.metersOut, 0) / input.specification.standardOutputMeters);
  const coatingKg = input.sourceRoll.meters * (input.sourceRoll.widthCm / 100) *
    input.specification.coatingGrammageGPerM2 / 1000;
  const outputKg = input.outputs.reduce((sum, row) => sum + row.weightKg, 0) + input.scrapWeightKg;
  assert.equal(input.sourceRoll.meters, 100);
  assert.equal(recipeKg, 0.15);
  assert.equal(coatingKg, 0.15);
  assert.equal(input.sourceRoll.weightKg + recipeKg, 20.15);
  assert.equal(outputKg, 20.15);
  assert.equal(input.recipeWip.initialKg, 0.15);
  assert.equal(input.recipeWip.expectedRemainingKg, 0);
  assert.equal(plan.status, 'READY_FOR_TARGET_PREFLIGHT');
  assert.equal(plan.mode, 'PLAN_ONLY');
  assert.equal(plan.fixturePersisted, false);
  assert.equal(plan.databaseWrites, false);
  assert.equal(JSON.stringify(input), before, 'the offline validator must not mutate its fixture input');
});

test('all fixture plan values are run-scoped and never marked persisted by the offline builder', () => {
  for (const runId of RUNS) {
    const plan = fixtureContracts.buildFixturePlan(runId, 'EXEC-ISOLATION');
    assert.match(plan.namespace, /^TEST_ONLY:/);
    assert.equal(plan.fixturePersisted, false);
    assert.equal(plan.databaseWrites, false);
    assert.equal(plan.mode, 'PLAN_ONLY');
  }
});
