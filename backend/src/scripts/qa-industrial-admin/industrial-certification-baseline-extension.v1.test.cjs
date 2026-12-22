'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const operating = require('./seal-operating-baseline');
const { HISTORICAL_BASELINE_REFERENCE, MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const productionRules = require('../../modules/telares/productionRules');
const formulaPolicy = require('../../modules/extrusion/services/formulaMachinePolicy');
const rollOutputs = require('../../modules/wip/rollTransformationOutputs');
const extension = require('./industrial-certification-baseline-extension.v1.cjs');

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const executionKey = '123e4567-e89b-42d3-a456-426614174000';
const target = {
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  marker: 'traceflow-qa-industrial-disposable-v1',
  migrator: 'traceflow_test_disposable_migrator',
  instanceId: '923e4567-e89b-42d3-a456-426614174000',
};

function tableCounts(total) {
  const counts = new Array(MASTER_DATA_TABLES.length).fill(1);
  counts[0] = total - (counts.length - 1);
  return counts;
}

function makeSnapshot(version, counts, seed, rowSets = null) {
  const tables = MASTER_DATA_TABLES.map((contract, index) => {
    const rowHashes = rowSets?.[contract.table] || Array.from({ length: counts[index] }, (_, row) => sha(`${seed}:${contract.table}:${row}`));
    return {
      table: contract.table,
      rowCount: counts[index],
      sha256: sha(`${seed}:table:${contract.table}`),
      protectedColumns: contract.immutableCols,
      rowHashes,
    };
  });
  return {
    fingerprintVersion: version,
    database: target.database,
    host: target.host,
    port: target.port,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: counts.reduce((sum, count) => sum + count, 0),
    globalMasterDataSha256: sha(`${seed}:global`),
    tables,
  };
}

function makeValidExtension() {
  const originalCounts = tableCounts(HISTORICAL_BASELINE_REFERENCE.totalMasterRows);
  const afterInitCounts = tableCounts(2025);
  const originalTables = MASTER_DATA_TABLES.map((contract, index) => ({
    table: contract.table,
    rowCount: originalCounts[index],
    sha256: sha(`original-table:${contract.table}`),
    protectedColumns: contract.immutableCols,
    rowHashes: Array.from({ length: originalCounts[index] }, (_, row) => sha(`original:${contract.table}:${row}`)),
  }));
  const originalRows = Object.fromEntries(originalTables.map((entry) => [entry.table, entry.rowHashes]));
  const historicalBeforeRows = {};
  const historicalAfterRows = {};
  const operationalBeforeRows = {};
  const operationalAfterRows = {};
  const insertedRows = {};
  const rowTransitions = [];
  const deltas = { ...extension.EXPECTED_DELTA };

  for (let index = 0; index < MASTER_DATA_TABLES.length; index += 1) {
    const table = MASTER_DATA_TABLES[index].table;
    const original = originalRows[table];
    const historicalBefore = [...original, ...Array.from({ length: afterInitCounts[index] - original.length }, (_, row) => sha(`init:${table}:${row}`))];
    const operationalBefore = Array.from({ length: afterInitCounts[index] }, (_, row) => sha(`v3-before:${table}:${row}`));
    const insertedCount = deltas[table] || 0;
    const historicalInserted = Array.from({ length: insertedCount }, (_, row) => sha(`ext-v2:${table}:${row}`));
    const operationalInserted = Array.from({ length: insertedCount }, (_, row) => sha(`ext-v3:${table}:${row}`));
    const historicalAfter = [...historicalBefore, ...historicalInserted];
    const operationalAfter = [...operationalBefore, ...operationalInserted];
    historicalBeforeRows[table] = historicalBefore;
    historicalAfterRows[table] = historicalAfter;
    operationalBeforeRows[table] = operationalBefore;
    operationalAfterRows[table] = operationalAfter;
    insertedRows[table] = { insertedCount, historicalV2RowHashes: historicalInserted, operationalV3RowHashes: operationalInserted };
    rowTransitions.push({
      table,
      historicalV2BeforeRowHashes: historicalBefore,
      historicalV2AfterRowHashes: historicalAfter,
      historicalV2InsertedRowHashes: historicalInserted,
      operationalV3BeforeRowHashes: operationalBefore,
      operationalV3AfterRowHashes: operationalAfter,
      operationalV3InsertedRowHashes: operationalInserted,
    });
  }

  const historicalOriginal = makeSnapshot(2, originalCounts, 'historical-original', originalRows);
  historicalOriginal.globalMasterDataSha256 = HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256;
  historicalOriginal.tables.forEach((table) => { table.sha256 = sha(`original-table:${table.table}`); });
  const historicalAfterInit = makeSnapshot(2, afterInitCounts, 'historical-after-init', historicalBeforeRows);
  const operationalBefore = makeSnapshot(3, afterInitCounts, 'operational-before', operationalBeforeRows);
  const historicalAfterExtensionCounts = afterInitCounts.map((count, index) => count + (deltas[MASTER_DATA_TABLES[index].table] || 0));
  const operationalAfterExtensionCounts = [...historicalAfterExtensionCounts];
  const historicalAfterExtension = makeSnapshot(2, historicalAfterExtensionCounts, 'historical-after-extension', historicalAfterRows);
  const operationalAfter = makeSnapshot(3, operationalAfterExtensionCounts, 'operational-after-extension', operationalAfterRows);

  for (const contract of MASTER_DATA_TABLES) {
    const table = contract.table;
    if (!deltas[table]) {
      const beforeV2 = historicalAfterInit.tables.find((row) => row.table === table);
      const afterV2 = historicalAfterExtension.tables.find((row) => row.table === table);
      const beforeV3 = operationalBefore.tables.find((row) => row.table === table);
      const afterV3 = operationalAfter.tables.find((row) => row.table === table);
      afterV2.sha256 = beforeV2.sha256;
      afterV3.sha256 = beforeV3.sha256;
    }
  }
  historicalAfterExtension.globalMasterDataSha256 = sha('historical-after-extension-global');
  operationalAfter.globalMasterDataSha256 = sha('operational-after-extension-global');

  const historicalOriginalV2 = {
    fingerprintVersion: 2,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    tables: historicalOriginal.tables.map(({ table, rowCount, sha256, protectedColumns, rowHashes }) => ({ table, rowCount, sha256, protectedColumns, rowHashes })),
  };
  const priorCore = {
    format: operating.OPERATING_BASELINE_FORMAT,
    formatVersion: 1,
    target,
    transitionEvidence: { historicalBaselineV2: historicalOriginalV2, historicalAfterV2: historicalAfterInit },
    operatingFingerprint: operationalBefore,
  };
  const priorDocument = operating.sealOperatingBaseline(priorCore);
  const priorBytes = Buffer.from(JSON.stringify(priorDocument));
  const historicalBaselineEvidence = {
    fingerprintVersion: 2,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    rowHashes: historicalOriginal.tables.map(({ table, rowCount, rowHashes }) => ({ table, rowCount, rowHashes })),
  };
  const fixtureCatalog = extension.buildFixtureCatalog(executionKey);
  const totalDelta = Object.values(extension.EXPECTED_DELTA).reduce((sum, count) => sum + count, 0);
  const document = extension.sealExtension({
    format: extension.EXTENSION_FORMAT,
    contractVersion: extension.CONTRACT_VERSION,
    status: 'SEALED',
    sealedAt: '2026-12-14T09:00:00.000Z',
    target,
    priorOperatingSeal: {
      fileName: operating.OPERATING_BASELINE_FILE_NAME,
      fileSha256: sha(priorBytes),
      embeddedBytesSha256: sha(priorBytes),
      rawFileBase64: priorBytes.toString('base64'),
      document: priorDocument,
    },
    fixtureNamespace: fixtureCatalog.namespace,
    extensionEvidence: {
      fixtureCatalog,
      catalogScope: {
        insertedTables: [...extension.INSERT_TABLE_ALLOWLIST],
        noClientMaterialReferences: true,
        unitReference: { code: 'KG', id: 1, inserted: false },
        resolvedReferenceIds: { unitId: 1, extruderId: 100, extruderMachineNumber: 2, subareaId: 101, subareaNomenclature: 'TR' },
        insertedRecordIds: {
          familyId: 1, materialCodeId: 2, materialId: 3, formulaId: 4, ingredientId: 5,
          extrusionPtiId: 6, laminatedPtiId: 7, extruderFormulaId: 8, bomId: 9, bomItemId: 10,
          laminadoSpecificationId: 11, laminadoRecipeId: 12, formulaAllowedExtruderId: 100,
          ptiInBomId: 6, ptiCount: 2, recipeMaterialId: 3, laminatedOutputPtiId: 7, allowedBomIds: [9],
        },
        fixtureMeasurements: { inputRollKg: 6.5, inputMeters: 100, rollWidthCm: 50, rollWeightGPerM: 65,
          coatingAreaM2: 50, coatingGrammageGPerM2: 20, coatingMaterialKg: 1, expectedOutputKg: 7.5,
          outputCount: 2, eachOutputMeters: 50, eachOutputKg: 3.75, fixtureOnly: true, physicalMeasurementEvidence: false },
        fixturePtiWeightProfiles: {
          extrusionInput: { unit_weight_kg: 1, empty_spool_weight_kg: 0.1, unit_weight_includes_spool_tare: true,
            netUnitWeightKg: 0.9, fixtureOnly: true, physicalWeighingEvidence: false },
          laminatedOutput: { unit_weight_kg: null, empty_spool_weight_kg: null,
            unit_weight_includes_spool_tare: null, physicalWeightStandardAsserted: false },
        },
      },
      priorHistoricalBaseline: historicalBaselineEvidence,
      historicalV2: { before: historicalAfterInit, after: historicalAfterExtension },
      operationalV3: { before: operationalBefore, after: operationalAfter },
      rowTransitions: { tables: rowTransitions },
      tableDeltas: deltas,
      insertedRows,
      guards: { before: 60, after: 60, contractVerifiedBefore: true, contractVerifiedAfter: true },
      transaction: { isolation: 'SERIALIZABLE', committed: true, insertOnly: true, usedDelete: false, usedUpdate: false,
        usedTruncate: false, role: target.migrator, target: target.database },
    },
    finalOperatingFingerprint: operationalAfter,
  });
  return { document, operationalBefore, operationalAfter, priorBytes, historicalOriginal };
}

test('fixture is TEST_ONLY, uses current routes, and caps Laminado at two outputs', () => {
  const catalog = extension.buildFixtureCatalog(executionKey);
  assert.equal(catalog.fixtureClass, 'TEST_ONLY');
  assert.match(catalog.records.formula.code, /^F-EXT-CUSTOM-[A-Z0-9]+(?:-[A-Z0-9]+)*$/);
  assert.equal(catalog.records.pti.extrusion.unit_weight_kg - catalog.records.pti.extrusion.empty_spool_weight_kg, 0.9);
  assert.equal(catalog.records.pti.laminado.unit_weight_kg, null);
  assert.equal(catalog.expectedDelta.pti_products, 2);
  assert.equal(catalog.expectedDelta.production_bom_items, 1);
  assert.equal(catalog.records.bom.product_kind, 'ROLLO_TELA');
  assert.equal(catalog.records.bomItem.ratio_percentage, 100);
  assert.equal(catalog.records.laminadoSpecification.is_active, true);
  assert.equal(catalog.records.laminadoSpecification.is_catalog_master, false);
  assert.equal(catalog.records.laminadoSpecification.loom_roll_requirements.max_outputs_per_input, 2);
  assert.equal(catalog.records.laminadoSpecificationMaterial.quantity, 1);
  assert.equal(catalog.records.laminadoSpecification.coating_grammage_g_per_m2, 20);
  assert.equal(catalog.records.laminadoSpecification.expected_output_quantity, 2);
  const valid = productionRules.normalizeProductionRoute(catalog.records.bom.default_route, 'ROLLO_TELA');
  assert.deepEqual(valid, ['TELARES', 'LAMINADO', 'CORTE']);
  assert.equal(productionRules.assertRouteAllowedByCatalog(valid, catalog.records.bom.allowed_routes), true);
  const split = rollOutputs.normalizeRollOutputs({
    specification: catalog.records.laminadoSpecification,
    outputs: [
      { virgin_qr_code: 'TEST_ONLY-EXT-OUT-1', meters_out: 50, weight_out_kg: 3.75 },
      { virgin_qr_code: 'TEST_ONLY-EXT-OUT-2', meters_out: 50, weight_out_kg: 3.75 },
    ],
    input_meters: 100,
    input_weight_kg: 6.5,
  });
  assert.equal(split.output_count, 2);
  assert.equal(split.total_meters_out, 100);
  assert.equal(split.total_weight_out_kg, 7.5);
  assert.equal(6.5 + catalog.records.laminadoSpecificationMaterial.quantity, split.total_weight_out_kg);
  assert.equal(formulaPolicy.getClientFormulaKind(catalog.records.formula), 'FIXED');
  const resolved = extension.resolveFixtureReferences(catalog, { extruderId: 42, bomId: 84 });
  assert.deepEqual(resolved.formula.allowed_extruders, [42]);
  assert.deepEqual(resolved.laminadoSpecification.loom_roll_requirements.allowed_bom_ids, [84]);
  assert.equal(formulaPolicy.isClientFormulaAllowedOnMachine(resolved.formula,
    { id: 42, code: 'EXT-02', machine_number: 2, status: 'ACTIVE', is_active: true, is_dynamic_member: false }), true);
  assert.equal(formulaPolicy.isClientFormulaAllowedOnMachine(resolved.formula,
    { id: 1, code: 'EXT-01', machine_number: 1, status: 'ACTIVE', is_active: true, is_dynamic_member: false }), false);
  assert.throws(() => extension.resolveFixtureReferences(catalog, { extruderId: 0, bomId: 84 }), { code: 'FIXTURE_REFERENCE_INVALID' });
});

test('fixture catalog rejects changed rows or expanded insert allowlists', () => {
  const catalog = extension.buildFixtureCatalog(executionKey);
  assert.equal(extension.assertFixtureCatalog(catalog).namespace, catalog.namespace);
  const tampered = structuredClone(catalog);
  tampered.records.bom.default_route = ['TELARES', 'VENTA'];
  assert.throws(() => extension.assertFixtureCatalog(tampered), { code: 'FIXTURE_CATALOG_INVALID' });
  assert.throws(() => extension.assertExactDeltaCounts({ ...extension.EXPECTED_DELTA, users: 1 }), { code: 'INSERT_TABLE_ALLOWLIST_MISMATCH' });
});

test('row multiset transition accepts only the exact inserted hashes', () => {
  const before = [sha('a'), sha('b')];
  const inserted = sha('c');
  const after = [...before, inserted];
  assert.equal(extension.assertInsertOnlySnapshot({ beforeRows: before, afterRows: after, insertedRowHashes: [inserted],
    expectedDelta: 1, table: 'materials', label: 'test' }).insertedRows, 1);
  assert.throws(() => extension.assertInsertOnlySnapshot({ beforeRows: before, afterRows: [before[0], inserted],
    insertedRowHashes: [inserted], expectedDelta: 1, table: 'materials', label: 'test' }), { code: 'BASELINE_ROW_REMOVED' });
  assert.throws(() => extension.assertInsertOnlySnapshot({ beforeRows: before, afterRows: after, insertedRowHashes: [sha('wrong')],
    expectedDelta: 1, table: 'materials', label: 'test' }), { code: 'INSERT_DELTA_MISMATCH' });
});

test('inserted row manifest sorts multi-row table hashes like the sealed multiset transition', () => {
  const historicalBaseline = {
    tables: MASTER_DATA_TABLES.map((contract) => ({
      table: contract.table,
      protectedColumns: contract.immutableCols,
    })),
  };
  const rows = new Map(extension.INSERT_TABLE_ALLOWLIST.map((table) => [table, { count: 0, rawRows: [] }]));
  const ptiContract = MASTER_DATA_TABLES.find((contract) => contract.table === 'pti_products');
  const row = (id) => Object.fromEntries(ptiContract.immutableCols.map((column) => [column, column === 'id' ? id : `${id}:${column}`]));
  rows.set('pti_products', { count: 2, rawRows: [row(2), row(1)] });

  const manifest = extension.buildProjectionInsertedRows(rows, historicalBaseline).get('pti_products');
  assert.deepEqual(manifest.v2, [...manifest.v2].sort());
  assert.deepEqual(manifest.v3, [...manifest.v3].sort());
});

test('extension seal carries the original baseline and exact v2/v3 row transitions', () => {
  const { document } = makeValidExtension();
  assert.equal(extension.assertExtensionSealContract(document), true);
  assert.equal(extension.verifyExtensionSeal(document), true);
  assert.equal(document.extensionEvidence.priorHistoricalBaseline.totalMasterRows, 187);
  assert.equal(document.extensionEvidence.guards.before, 60);
  assert.equal(document.extensionEvidence.guards.after, 60);
  assert.equal(document.finalOperatingFingerprint.totalMasterRows, 2025 + 12);
});

test('extension seal rejects a missing original historical row even if resealed', () => {
  const { document } = makeValidExtension();
  const tampered = structuredClone(document);
  tampered.extensionEvidence.rowTransitions.tables[0].historicalV2BeforeRowHashes.pop();
  tampered.extensionEvidence.historicalV2.before.tables[0].rowHashes.pop();
  tampered.extensionEvidence.historicalV2.before.tables[0].rowCount -= 1;
  tampered.extensionEvidence.historicalV2.before.totalMasterRows -= 1;
  tampered.extensionEvidence.rowTransitions.tables[0].historicalV2AfterRowHashes.pop();
  tampered.extensionEvidence.historicalV2.after.tables[0].rowHashes.pop();
  tampered.extensionEvidence.historicalV2.after.tables[0].rowCount -= 1;
  tampered.extensionEvidence.historicalV2.after.totalMasterRows -= 1;
  tampered.extensionEvidence.operationalV3.before.totalMasterRows -= 1;
  tampered.extensionEvidence.operationalV3.after.totalMasterRows -= 1;
  tampered.finalOperatingFingerprint.totalMasterRows -= 1;
  const resealed = extension.sealExtension(tampered);
  assert.throws(() => extension.assertExtensionSealContract(resealed));
});

test('live fingerprint helper accepts only the sealed final operational fingerprint', () => {
  const { document, operationalAfter } = makeValidExtension();
  assert.equal(extension.assertLiveFingerprintMatchesExtension(operationalAfter, document, { validatePriorSeal: false }), true);
  const wrong = structuredClone(operationalAfter);
  wrong.globalMasterDataSha256 = sha('other-target');
  assert.throws(() => extension.assertLiveFingerprintMatchesExtension(wrong, document, { validatePriorSeal: false }), { code: 'FINGERPRINT_MISMATCH' });
});

