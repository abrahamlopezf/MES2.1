'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const extension = require('./run17-run20-fixture-extension.v1.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const parentSeal = Object.freeze({
  status: 'SEALED',
  contractVersion: 3,
  fileSha256: 'a'.repeat(64),
  payloadSha256: 'b'.repeat(64),
  operationalFingerprint: 'c'.repeat(64),
  target: {
    profile: 'industrial-disposable',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1', port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: INSTANCE_ID,
  },
  guards: { active: true, count: 60 },
  historical: {
    rowCount: 187,
    sha256: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d',
    preserved: true,
  },
});

function makePlan() { return extension.buildFixturePackagePlan(parentSeal); }

function makeCollisionReadback(plan) {
  return { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', targetInstanceId: plan.target.instanceId, rows: [] };
}

function makeInsertedRows(plan) {
  const rows = [];
  const add = (runId, table, naturalKey, insertedColumns) => {
    const namespace = plan.runs[runId].namespace;
    const record = { runId, table, naturalKey, namespace, testOnly: true, insertedColumns };
    rows.push({ ...record, rowSha256: extension.deriveExecutionKey(parentSeal.payloadSha256, runId).padEnd(64, '0') });
  };
  const run17 = plan.runs['RUN-17'];
  add('RUN-17', 'pti_products', run17.plan.fixtureValues.scannedPti.code, ['code', 'name', 'is_active']);
  add('RUN-17', 'pti_products', run17.plan.fixtureValues.compatiblePti.code, ['code', 'name', 'is_active']);
  add('RUN-17', 'production_boms', run17.plan.fixtureValues.bom.code, ['code', 'name', 'subarea_id', 'is_active']);
  add('RUN-17', 'production_bom_items', `${run17.fixtureId}:BOM-ITEM-1`, ['bom_id', 'pti_product_id', 'ratio_percentage']);
  add('RUN-17', 'looms', run17.plan.fixtureValues.access.loomRef, ['code', 'name', 'subarea_id', 'supported_pti_types', 'supported_bom_ids', 'is_active']);

  const run20 = plan.runs['RUN-20'];
  add('RUN-20', 'material_families', `${run20.namespace}:MATERIAL-FAMILY`, ['code', 'name', 'is_active']);
  add('RUN-20', 'material_codes', `${run20.namespace}:MATERIAL-CODE`, ['code', 'name', 'is_active']);
  add('RUN-20', 'materials', run20.plan.fixtureValues.recipeWip.materialInternalCode, ['family_id', 'material_code_id', 'internal_code', 'base_unit_id', 'stock_unit_id', 'status', 'is_active']);
  add('RUN-20', 'pti_products', `${run20.namespace}:PTI-SOURCE`, ['code', 'name', 'formula_id', 'is_active']);
  add('RUN-20', 'production_boms', run20.plan.fixtureValues.inputBom.code, ['code', 'name', 'subarea_id', 'default_route', 'allowed_routes', 'is_active']);
  add('RUN-20', 'production_bom_items', `${run20.fixtureId}:BOM-ITEM-1`, ['bom_id', 'pti_product_id', 'ratio_percentage', 'required_unit']);
  add('RUN-20', 'laminado_specifications', run20.plan.fixtureValues.specification.code, ['code', 'name', 'output_pti_code', 'loom_roll_requirements', 'is_active']);
  add('RUN-20', 'laminado_specification_materials', `${run20.fixtureId}:SPEC-MATERIAL-1`, ['laminado_spec_id', 'material_id', 'quantity', 'unit']);
  return rows;
}

function makeTransitionEvidence(plan, collisionProof) {
  return {
    targetInstanceId: plan.target.instanceId,
    guards: { active: true, countBefore: 60, countAfter: 60 },
    historical: {
      preserved: true,
      rowCountBefore: 187,
      rowCountAfter: 187,
      sha256Before: extension.REQUIRED_PARENT.historicalSha256,
      sha256After: extension.REQUIRED_PARENT.historicalSha256,
    },
    integrity: {
      protectedRowsUnchanged: true,
      operationalFingerprintBefore: plan.parentSeal.operationalFingerprint,
      operationalFingerprintAfter: 'd'.repeat(64),
      tableDeltas: extension.EXPECTED_CATALOG_ROW_COUNTS,
      insertedRows: makeInsertedRows(plan),
    },
    collisionProof,
  };
}

test('RUN-17/RUN-20 plan is deterministic, TEST_ONLY, and binds to the exact v3 parent', () => {
  const first = makePlan();
  const second = makePlan();
  assert.equal(first.planSha256, second.planSha256);
  assert.equal(first.status, 'PLAN_ONLY');
  assert.equal(first.databaseWrites, false);
  assert.notEqual(first.runs['RUN-17'].namespace, first.runs['RUN-20'].namespace);
  assert.ok(first.runs['RUN-17'].collisionKeys.every((row) => row.value && !Number.isInteger(row.value)));
  assert.ok(first.runs['RUN-20'].collisionKeys.some((row) => row.table === 'corte_laminado_orders'));
  assert.ok(first.runs['RUN-20'].workflowGenerated.some((row) => row.includes('picked items')));
  const run20 = first.runs['RUN-20'];
  assert.equal(extension.assertRun20ColumnContract(run20), true);
  assert.ok(run20.plan.fixtureValues.inputBom.code.length <= 50);
  assert.ok(run20.plan.fixtureValues.specification.code.length <= 50);
  assert.ok(run20.plan.fixtureValues.specification.outputPtiCode.length <= 50);
  assert.equal(run20.plan.fixtureValues.sourceRoll.bomRef, run20.plan.fixtureValues.inputBom.code);
  assert.equal(run20.plan.fixtureValues.specification.allowedBomRef, run20.plan.fixtureValues.inputBom.code);
  assert.ok(run20.collisionKeys.some((row) => row.table === 'laminado_specifications' &&
    row.column === 'output_pti_code' && row.value === run20.plan.fixtureValues.specification.outputPtiCode));
  assert.throws(() => extension.buildFixturePackagePlan({ ...parentSeal, target: { ...parentSeal.target, database: 'sistema_enterprise' } }),
    { code: 'PARENT_SEAL_INVALID' });
});

test('RUN-20 package binding rejects oversized codes or broken BOM/formula references', () => {
  const plan = makePlan();
  const run20 = structuredClone(plan.runs['RUN-20']);
  run20.plan.fixtureValues.inputBom.code = 'B'.repeat(51);
  assert.throws(() => extension.assertRun20ColumnContract(run20), { code: 'RUN20_COLUMN_CONTRACT_INVALID' });

  const mismatch = structuredClone(plan.runs['RUN-20']);
  mismatch.plan.fixtureValues.specification.allowedBomRef = 'OTHER-TEST_ONLY-BOM';
  assert.throws(() => extension.assertRun20ColumnContract(mismatch), { code: 'RUN20_COLUMN_CONTRACT_INVALID' });

  const wrongFormula = structuredClone(plan.runs['RUN-20']);
  wrongFormula.plan.fixtureValues.sourcePti.formulaRef = 'PARENT_V3.RUN06.formula.code';
  assert.throws(() => extension.assertRun20ColumnContract(wrongFormula), { code: 'RUN20_COLUMN_CONTRACT_INVALID' });
});

test('collision preflight is read-only, instance-bound, and fails closed on any reused natural key', () => {
  const plan = makePlan();
  const empty = extension.assertCollisionReadback(plan, makeCollisionReadback(plan));
  assert.equal(empty.verified, true);
  assert.ok(empty.checked > 0);
  assert.throws(() => extension.assertCollisionReadback(plan, {
    ...makeCollisionReadback(plan),
    rows: [{ table: 'pti_products', column: 'code', value: plan.runs['RUN-17'].plan.fixtureValues.scannedPti.code }],
  }), { code: 'FIXTURE_IDENTITY_COLLISION' });
  assert.throws(() => extension.assertCollisionReadback(plan, { ...makeCollisionReadback(plan), targetInstanceId: 'other-instance' }),
    { code: 'COLLISION_READBACK_INVALID' });
});

test('extension seal requires 60 guards, intact historical baseline and exact allowlisted TEST_ONLY deltas', () => {
  const plan = makePlan();
  const collisionProof = extension.assertCollisionReadback(plan, makeCollisionReadback(plan));
  const document = extension.sealFixturePackagePlan(plan, { collisionProof, transitionEvidence: makeTransitionEvidence(plan, collisionProof) });
  assert.equal(document.status, 'SEALED');
  assert.equal(extension.verifyFixturePackageSeal(document), true);
  assert.equal(document.databaseWrites, false);
  const invalid = makeTransitionEvidence(plan, collisionProof);
  invalid.guards.countAfter = 59;
  assert.throws(() => extension.sealFixturePackagePlan(plan, { collisionProof, transitionEvidence: invalid }),
    { code: 'FIXTURE_TRANSITION_EVIDENCE_INVALID' });
  const forbiddenColumn = makeTransitionEvidence(plan, collisionProof);
  forbiddenColumn.integrity.insertedRows[0].insertedColumns.push('deleted_at');
  assert.throws(() => extension.sealFixturePackagePlan(plan, { collisionProof, transitionEvidence: forbiddenColumn }),
    { code: 'FIXTURE_TRANSITION_EVIDENCE_INVALID' });
});
