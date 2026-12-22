'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v2 = require('./run20-source-fixture-contract.v2.cjs');
const v9 = require('./industrial-run20-fixture-extension.v9.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { HISTORICAL_BASELINE_REFERENCE } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const instanceId = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const v7FileSha = 'b'.repeat(64);
function snapshot(version, total, globalSha) {
  const counts = Array.from({ length: MASTER_DATA_TABLES.length }, (_, i) => i === 0 ? total - MASTER_DATA_TABLES.length + 1 : 1);
  return { fingerprintVersion: version, masterTablesEvaluated: MASTER_DATA_TABLES.length, totalMasterRows: total,
    globalMasterDataSha256: globalSha, tables: MASTER_DATA_TABLES.map((table, i) => ({ table: table.table,
      protectedColumns: table.immutableCols, rowCount: counts[i], sha256: 'a'.repeat(64),
      rowHashes: Array.from({ length: counts[i] }, () => 'c'.repeat(64)) })) };
}
function makeParent() {
  const historicBefore = snapshot(2, 2204, '1'.repeat(64));
  const historicAfter = snapshot(2, 2216, '2'.repeat(64));
  const operationalBefore = snapshot(3, 2204, '3'.repeat(64));
  const operationalAfter = snapshot(3, v2.V8_OPERATIONAL.rowCount, v2.V8_OPERATIONAL.sha256);
  const v7 = { fileSha256: v7FileSha, document: { version: 7 } };
  const document = v3.sealExtension({ format: 'traceflow-run12-fixture-extension', version: 8, status: 'SEALED',
    parentFileSha256: v7FileSha, target: { ...TARGET_IDENTITY, instanceId },
    before: { historicalV2: historicBefore, operationalV3: operationalBefore },
    after: { historicalV2: historicAfter, operationalV3: operationalAfter },
    catalog: { formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', ptiCode: 'TEST_ONLY_V8_PTI_0123456789AB' },
    inserted: { formulas: [{ id: 801, code: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', is_active: true }],
      pti_products: [{ id: 802, code: 'TEST_ONLY_V8_PTI_0123456789AB', formula_id: 801, is_active: true }] },
    guards: { before: 60, after: 60 }, transaction: { isolation: 'SERIALIZABLE', insertOnly: true, existingRowsChanged: false } });
  return { fileSha256: v2.V8_PARENT_FILE_SHA256, document, parent: v7 };
}
function pinnedBaseline() {
  const baseline = snapshot(2, v9.HISTORICAL.rowCount, v9.HISTORICAL.sha256);
  baseline.database = TARGET_IDENTITY.database;
  return { baseline, fileSha256: HISTORICAL_BASELINE_REFERENCE.fileSha256 };
}
const readback = { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', ...TARGET_IDENTITY, instanceId,
  operationalFingerprint: v2.V8_OPERATIONAL.sha256, fingerprintMatchesParent: true,
  historicalRowCount: 187, historicalSha256: v9.HISTORICAL.sha256, guardsActive: true, guardCount: 60,
  activeLaminadoSpecificationCount: 0, activeQueueOrMachineWritesAllowed: false,
  machineQueueSnapshot: { readOnly: true, writesAllowed: false, noWritesPlanned: true, sha256: 'd'.repeat(64) },
  machineQueueSnapshotAfter: { sha256: 'd'.repeat(64) } };
function fixture() {
  const parent = makeParent();
  const plan2 = v2.buildPlan(parent, readback, pinnedBaseline());
  return { parent, plan2, plan9: v9.buildPlan(parent, readback, plan2) };
}
function evidence(plan) {
  const insertedRows = [];
  for (const table of Object.keys(v9.TABLE_DELTAS)) {
    let naturalKey = `${plan.namespace}:${table}:1`;
    let returningRow = { id: 1, fixture_namespace: plan.namespace };
    const allowed = v9.CATALOG_INSERT_ALLOWLIST[table] || v2.SOURCE_FIXTURE_INSERTS[table];
    const masterTable = MASTER_DATA_TABLES.find((candidate) => candidate.table === table);
    for (const column of masterTable?.immutableCols || []) if (!Object.hasOwn(returningRow, column)) returningRow[column] = null;
    if (table === 'material_families' || table === 'material_codes' || table === 'pti_products' ||
        table === 'production_boms' || table === 'laminado_specifications') returningRow.code = naturalKey;
    let insertedColumns = [allowed[0]];
    if (table === 'materials') returningRow.internal_code = naturalKey;
    if (table === 'pti_products') {
      returningRow.code = naturalKey; returningRow.unit_weight_kg = 0.5; returningRow.empty_spool_weight_kg = 0.05;
      returningRow.specifications = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
      insertedColumns = ['code','unit_weight_kg','empty_spool_weight_kg','specifications'];
    }
    if (table === 'production_boms') {
      returningRow.code = naturalKey; returningRow.output_weight_kg = 12.09;
      returningRow.description = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
      insertedColumns = ['code','output_weight_kg','description'];
    }
    if (table === 'production_bom_items') {
      returningRow.required_quantity = 0.15; returningRow.notes = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
      insertedColumns = ['required_quantity','notes'];
    }
    if (table === 'laminado_specifications') {
      returningRow.code = naturalKey; returningRow.coating_grammage_g_per_m2 = 1;
      returningRow.description = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
      insertedColumns = ['code','coating_grammage_g_per_m2','description'];
    }
    if (table === 'laminado_specification_materials') {
      returningRow.quantity = 0.15; returningRow.notes = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
      insertedColumns = ['quantity','notes'];
    }
    if (table === 'viajero_rolls') {
      returningRow.qr_code = naturalKey;
      returningRow.weight_kg = 20;
      returningRow.stages_history = [{ provenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }];
    }
    if (table === 'traceable_items') { returningRow.qr_code_id = 1; returningRow.metadata = { fixture_provenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }; }
    const row = { table, naturalKey, namespace: plan.namespace, testOnly: true, returningRow };
    insertedRows.push({ ...row, insertedColumns, rowSha256: v9.sha256(returningRow) });
  }
  const operationalFingerprintBefore = structuredClone(plan.parentV8OperationalFingerprintSnapshot);
  const operationalFingerprintAfter = structuredClone(operationalFingerprintBefore);
  const historicalFingerprintBefore = structuredClone(plan.parentV8HistoricalFingerprintSnapshot);
  const historicalFingerprintAfter = structuredClone(historicalFingerprintBefore);
  for (const row of insertedRows.filter((candidate) => v9.CATALOG_INSERT_ALLOWLIST[candidate.table])) {
    const contract = MASTER_DATA_TABLES.find((candidate) => candidate.table === row.table);
    const table = operationalFingerprintAfter.tables.find((candidate) => candidate.table === row.table);
    table.rowHashes.push(v3.hashTableProjection(row.returningRow, contract.immutableCols));
    table.rowCount += 1;
    table.sha256 = 'e'.repeat(64);
    const historicalTable = historicalFingerprintAfter.tables.find((candidate) => candidate.table === row.table);
    const historicalBeforeTable = historicalFingerprintBefore.tables.find((candidate) => candidate.table === row.table);
    historicalTable.rowHashes.push(v3.hashTableProjection(row.returningRow, historicalBeforeTable.protectedColumns));
    historicalTable.rowCount += 1;
    historicalTable.sha256 = 'a'.repeat(64);
  }
  operationalFingerprintAfter.totalMasterRows += 8;
  operationalFingerprintAfter.globalMasterDataSha256 = 'f'.repeat(64);
  historicalFingerprintAfter.totalMasterRows += 8;
  historicalFingerprintAfter.globalMasterDataSha256 = 'b'.repeat(64);
  return { target: { instanceId: plan.target.instanceId },
    parentV8FileSha256: plan.parentV8FileSha256,
    parentV8OperationalFingerprint: plan.parentV8OperationalFingerprint,
    parentV8SealUnchanged: true,
    historical: { rowCount: 187, sha256: v9.HISTORICAL.sha256, fileSha256: v9.HISTORICAL.fileSha256, preserved: true },
    guards: { before: 60, after: 60 },
    machineQueueSnapshotBefore: { readOnly: true, writesAllowed: false, sha256: 'd'.repeat(64) },
    machineQueueSnapshotAfter: { readOnly: true, writesAllowed: false, sha256: 'd'.repeat(64) },
    machineQueueWritesObserved: false, updateDeleteTruncateObserved: false,
    pickWorkflowReadback: { source: 'CorteService.pickRoll', persistedReadback: true,
      traceabilityMovementCount: 1, traceabilityMovementType: 'TRANSFERENCIA_AREA', routingLogCount: 2,
      routingLogActions: ['RECOGIDA_ORDEN_CORTE_CONFIRMADA', 'SOLICITUD_CORTE_A_LAMINADO'],
      sourceRollScopedCountsBefore: { traceability_movements: 0, viajero_routing_logs: 0 },
      sourceRollScopedCountsAfter: { traceability_movements: 1, viajero_routing_logs: 2 },
      sourceRollId: 1, movementQuantityKg: 20,
      movementMassProvenance: 'INHERITED_TEST_ONLY_SOURCE_ROLL; NOT A PHYSICAL SCALE READING' },
    operationalFingerprintBefore, operationalFingerprintAfter, historicalFingerprintBefore, historicalFingerprintAfter,
    writeOperations: Object.keys(v9.TABLE_DELTAS).map(() => 'INSERT'),
    writtenTables: Object.keys(v9.TABLE_DELTAS).sort(), tableDeltas: { ...v9.TABLE_DELTAS }, insertedRows };
}

test('V9 binds insert-only fixture extension to the exact V8 parent and expected row deltas', () => {
  const { plan2, plan9 } = fixture();
  assert.equal(plan9.status, 'PLAN_ONLY_NOT_EXECUTED');
  assert.equal(plan9.parentV8FileSha256, v2.V8_PARENT_FILE_SHA256);
  assert.deepEqual(plan9.tableDeltas, v9.TABLE_DELTAS);
  assert.equal(plan9.databaseWrites, false);
  assert.equal(plan9.fixturePlanSha256, plan2.planSha256);
  assert.deepEqual(v9.FORBIDDEN_TABLES, ['extruders', 'extruder_queues', 'looms']);
});

test('V9 fixture seal requires exact RETURNING hashes, TEST_ONLY provenance, 60 guards and unchanged machine/queue snapshot', () => {
  const { plan9 } = fixture();
  const sealed = v9.sealExtension(plan9, evidence(plan9));
  assert.equal(v9.assertExtension(sealed), true);
  assert.equal(sealed.status, 'FIXTURE_SEALED_NOT_RUN_CERTIFIED');
  assert.equal(sealed.operationalFingerprintCandidate.totalMasterRows, 2224);
  assert.equal(sealed.operationalFingerprintCandidate.globalMasterDataSha256, 'f'.repeat(64));
  assert.equal(sealed.operationalFingerprintCandidateSha256, v9.sha256(sealed.operationalFingerprintCandidate));
  assert.equal(sealed.runCertification, 'NOT_CERTIFIED_UNTIL_UI_EXECUTION_AND_PERSISTED_READBACKS');
  const altered = structuredClone(evidence(plan9));
  altered.insertedRows[0].returningRow.name = 'tampered';
  assert.throws(() => v9.sealExtension(plan9, altered), { code: 'RUN20_V9_BLOCKED' });
});

test('V9 rejects table delta drift, machine/queue writes, non-INSERT operations and missing provenance', () => {
  const { plan9 } = fixture();
  const mutations = [
    (e) => { e.tableDeltas.viajero_rolls = 2; },
    (e) => { e.writtenTables.push('traceability_movements'); },
    (e) => { e.machineQueueWritesObserved = true; },
    (e) => { e.writeOperations[0] = 'UPDATE'; },
    (e) => { e.historical.fileSha256 = 'f'.repeat(64); },
    (e) => { e.insertedRows.find((r) => r.table === 'viajero_rolls').returningRow.stages_history = []; },
    (e) => { e.insertedRows.find((r) => r.table === 'traceable_items').returningRow.metadata = {}; },
    (e) => { e.parentV8SealUnchanged = false; },
    (e) => { e.guards.after = 59; },
    (e) => { e.machineQueueSnapshotAfter.sha256 = 'e'.repeat(64); },
  ];
  for (const mutate of mutations) {
    const e = evidence(plan9); mutate(e);
    assert.throws(() => v9.sealExtension(plan9, e), { code: 'RUN20_V9_BLOCKED' });
  }
});

test('V9 seals the extended baseline before Corte pickup and never certifies the run', () => {
  const { plan9 } = fixture();
  const beforeRun = evidence(plan9);
  delete beforeRun.pickWorkflowReadback;
  const sealed = v9.sealExtension(plan9, beforeRun);
  assert.equal(sealed.fixtureBaselineSeal, 'SEALED_BEFORE_RUN_EXECUTION');
  assert.equal(sealed.status, 'FIXTURE_SEALED_NOT_RUN_CERTIFIED');
  assert.equal(sealed.runCertification, 'NOT_CERTIFIED_UNTIL_UI_EXECUTION_AND_PERSISTED_READBACKS');
});

test('V9 rejects any unplanned master fingerprint row or missing inserted catalog hash', () => {
  const { plan9 } = fixture();
  const missing = evidence(plan9);
  const pti = missing.insertedRows.find((row) => row.table === 'pti_products');
  const ptiTable = missing.operationalFingerprintAfter.tables.find((table) => table.table === 'pti_products');
  const expectedHash = v3.hashTableProjection(pti.returningRow, MASTER_DATA_TABLES.find((table) => table.table === 'pti_products').immutableCols);
  ptiTable.rowHashes.splice(ptiTable.rowHashes.indexOf(expectedHash), 1);
  ptiTable.rowCount -= 1; ptiTable.sha256 = 'a'.repeat(64);
  missing.operationalFingerprintAfter.totalMasterRows -= 1;
  assert.throws(() => v9.sealExtension(plan9, missing), { code: 'RUN20_V9_BLOCKED' });

  const extra = evidence(plan9);
  const unplanned = extra.operationalFingerprintAfter.tables.find((table) => table.table === 'areas');
  unplanned.rowHashes.push('9'.repeat(64)); unplanned.rowCount += 1; unplanned.sha256 = '8'.repeat(64);
  extra.operationalFingerprintAfter.totalMasterRows += 1;
  assert.throws(() => v9.sealExtension(plan9, extra), { code: 'RUN20_V9_BLOCKED' });
});

test('V9 requires TEST_ONLY non-scale provenance on each weight-bearing catalog RETURNING row', () => {
  const { plan9 } = fixture();
  for (const [table, field] of [
    ['pti_products', 'specifications'], ['production_boms', 'description'],
    ['production_bom_items', 'notes'], ['laminado_specifications', 'description'],
    ['laminado_specification_materials', 'notes'], ['traceable_items', 'metadata'],
  ]) {
    const e = evidence(plan9);
    const row = e.insertedRows.find((candidate) => candidate.table === table);
    if (field === 'metadata') row.returningRow.metadata = {};
    else row.returningRow[field] = 'synthetic marker missing';
    row.rowSha256 = v9.sha256(row.returningRow);
    assert.throws(() => v9.sealExtension(plan9, e), { code: 'RUN20_V9_BLOCKED' }, `${table}.${field}`);
  }
});
