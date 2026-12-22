'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v1 = require('./industrial-certification-baseline-extension.v1.cjs');
const v2 = require('./industrial-certification-baseline-extension.v2.cjs');
const v2Seeder = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const admin = require('./apply-admin');
const { isClientFormulaAllowedOnMachine } = require('../../modules/extrusion/services/formulaMachinePolicy');
const { MASTER_DATA_TABLES, HISTORICAL_BASELINE_REFERENCE } = require('../master-data-fingerprint');

const INSTANCE_ID = '123e4567-e89b-42d3-a456-426614174000';
const EXECUTION_KEY = '20261214-0700-4111-8111-111111111111';
const hash = (char) => char.repeat(64);
const jsonClone = (value) => JSON.parse(JSON.stringify(value));

function snapshot(fingerprintVersion, rowCounts, rowHashByTable, shaChar) {
  const tables = MASTER_DATA_TABLES.map(({ table, immutableCols }, index) => ({
    table,
    rowCount: rowCounts[index],
    sha256: hash(shaChar),
    protectedColumns: [...immutableCols],
    rowHashes: [...rowHashByTable[index]],
  }));
  return {
    fingerprintVersion,
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: rowCounts.reduce((sum, count) => sum + count, 0),
    globalMasterDataSha256: hash(shaChar),
    tables,
  };
}

function makeChainFixture() {
  const expectedDeltas = v2.EXPECTED_DELTA;
  const beforeCounts = MASTER_DATA_TABLES.map(() => 1);
  const beforeHashRows = MASTER_DATA_TABLES.map(() => [hash('1')]);
  const historicalBefore = snapshot(2, beforeCounts, beforeHashRows, 'a');
  const operationalBefore = snapshot(3, beforeCounts, beforeHashRows, 'b');
  const insertedRows = {};
  const historicalAfterRows = [];
  const operationalAfterRows = [];
  const afterCounts = [];
  const rowTransitions = [];

  MASTER_DATA_TABLES.forEach(({ table }, index) => {
    const delta = expectedDeltas[table] || 0;
    const addHashes = Array.from({ length: delta }, (_, offset) => hash('23456789abcdef0'[index + offset] || 'f')).sort();
    const histAfter = [...beforeHashRows[index], ...addHashes].sort();
    const opAfter = [...beforeHashRows[index], ...addHashes].sort();
    historicalAfterRows.push(histAfter);
    operationalAfterRows.push(opAfter);
    afterCounts.push(1 + delta);
    insertedRows[table] = { insertedCount: delta, historicalV2RowHashes: addHashes, operationalV3RowHashes: addHashes };
    rowTransitions.push({
      table,
      historicalV2BeforeRowHashes: beforeHashRows[index],
      historicalV2AfterRowHashes: histAfter,
      historicalV2InsertedRowHashes: addHashes,
      operationalV3BeforeRowHashes: beforeHashRows[index],
      operationalV3AfterRowHashes: opAfter,
      operationalV3InsertedRowHashes: addHashes,
    });
  });
  const historicalAfter = snapshot(2, afterCounts, historicalAfterRows, 'c');
  const operationalAfter = snapshot(3, afterCounts, operationalAfterRows, 'd');
  MASTER_DATA_TABLES.forEach(({ table }, index) => {
    if (!(expectedDeltas[table] > 0)) {
      historicalAfter.tables[index].sha256 = historicalBefore.tables[index].sha256;
      operationalAfter.tables[index].sha256 = operationalBefore.tables[index].sha256;
    }
  });
  const historicalRoot = {
    fingerprintVersion: HISTORICAL_BASELINE_REFERENCE.fingerprintVersion,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    rowHashes: MASTER_DATA_TABLES.map(({ table }) => ({ table, rowCount: 1, rowHashes: [hash('1')] })),
  };
  const priorOperatingSeal = { fileName: 'master-data-baseline-v3-operational.json', fileSha256: hash('f'), document: { format: 'fixture-only' } };
  const parent = {
    format: v1.EXTENSION_FORMAT,
    contractVersion: v1.CONTRACT_VERSION,
    status: 'SEALED',
    target: {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      marker: admin.TARGET.marker,
      migrator: admin.TARGET.migrator,
      instanceId: INSTANCE_ID,
    },
    extensionEvidence: {
      priorHistoricalBaseline: historicalRoot,
      historicalV2: { after: historicalBefore },
    },
    finalOperatingFingerprint: operationalBefore,
    priorOperatingSeal,
    artifactSeal: { algorithm: 'sha256', payloadSha256: hash('e') },
  };
  const parentBytes = Buffer.from(JSON.stringify(parent), 'utf8');
  const fixtureCatalog = v2.buildFixtureCatalog(EXECUTION_KEY);
  const ids = {
    materialCodeIds: [11, 12, 13, 14, 15, 16],
    materialIds: [21, 22, 23, 24, 25, 26],
    formulaIds: [31, 32, 33],
    ingredientIds: Array.from({ length: 18 }, (_, index) => 41 + index),
    ptiProductIds: [51, 52],
    extruderFormulaIds: [61, 62, 63, 64],
    bomId: 71,
    bomItemId: 72,
  };
  const extension = v2.sealExtension({
    format: v2.EXTENSION_FORMAT,
    contractVersion: v2.CONTRACT_VERSION,
    status: 'SEALED',
    target: { ...admin.TARGET, instanceId: INSTANCE_ID },
    fixtureNamespace: fixtureCatalog.namespace,
    priorOperatingSeal,
    parentSeal: {
      fileName: v1.EXTENSION_FILE_NAME,
      fileSha256: require('node:crypto').createHash('sha256').update(parentBytes).digest('hex'),
      embeddedBytesSha256: require('node:crypto').createHash('sha256').update(parentBytes).digest('hex'),
      payloadSha256: parent.artifactSeal.payloadSha256,
      rawFileBase64: parentBytes.toString('base64'),
      document: parent,
    },
    extensionEvidence: {
      transaction: { isolation: 'SERIALIZABLE', committed: true, insertOnly: true, usedDelete: false, usedUpdate: false, usedTruncate: false },
      guards: { before: 60, after: 60 },
      fixtureCatalog,
      tableDeltas: expectedDeltas,
      priorHistoricalBaseline: historicalRoot,
      parentFinalFingerprint: operationalBefore,
      historicalV2: { before: historicalBefore, after: historicalAfter },
      operationalV3: { before: operationalBefore, after: operationalAfter },
      rowTransitions,
      insertedRows,
      catalogScope: {
        insertedTables: [...v2.V2_INSERT_ALLOWLIST],
        references: { familyId: 1, unitId: 2, unitCode: 'KG', extruderId: 2, extruderCode: 'EXT-02', extruderMachineNumber: 2,
          run06DestinationExtruderCode: 'EXT-04', run06DestinationExtruderId: 4, run06DestinationExtruderMachineNumber: 4,
          subareaId: 4, subareaNomenclature: 'TR' },
        insertedRecordIds: ids,
        run01: { status: 'FIXTURE_ONLY_NOT_EXECUTED', bomId: ids.bomId, ptiProductId: ids.ptiProductIds[0], formulaId: ids.formulaIds[0], measurements: fixtureCatalog.run01.syntheticMeasurementContract },
        run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', sourceFormulaId: ids.formulaIds[0], targetFormulaId: ids.formulaIds[1],
          sourcePtiProductId: ids.ptiProductIds[0], targetPtiProductId: ids.ptiProductIds[1], measurements: fixtureCatalog.run07.syntheticMeasurementContract },
        run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', sourceExtruderId: 2, destinationExtruderId: 4,
          formulaId: ids.formulaIds[2], allowedExtruderIds: [2, 4], requiresPti: false },
        materialClassifier: { rule: 'internal_code begins with MP-', materials: fixtureCatalog.materials.map((item, index) => ({ id: ids.materialIds[index], internal_code: item.internal_code, fixtureOnly: true })) },
        noClientMaterialReferences: true,
      },
    },
    finalOperatingFingerprint: operationalAfter,
  });
  return { parent, parentBytes, extension, expectedDelta: expectedDeltas };
}

test('v2 fixture contract is namespaced, insert-only, compatible with EXT-02 and explicit about test measurements', () => {
  const catalog = v2.buildFixtureCatalog(EXECUTION_KEY);
  assert.deepEqual(v2.assertFixtureCatalog(catalog), catalog);
  assert.equal(catalog.materials.length, 6);
  assert.ok(catalog.materials.every((material) => material.internal_code.startsWith('MP-TEST-ONLY-') && /-\d{3}$/.test(material.internal_code)));
  assert.ok(catalog.materials.every((material) => material.internal_consecutive === material.internal_code.slice(-3)));
  assert.ok(catalog.formulas.every((formula) => formula.total_kg === 500 && formula.ingredients.reduce((sum, item) => sum + item.quantity, 0) === 500));
  assert.equal(catalog.formulas.length, 3);
  assert.equal(catalog.formulas[2].suffix, 'C');
  assert.deepEqual(catalog.formulas[2].allowedExtruderMachineNumbers, [2, 4]);
  assert.equal(catalog.formulas[2].ingredients.length, 6);
  assert.equal(catalog.formulas[2].ingredients.reduce((sum, item) => sum + item.quantity, 0), 500);
  assert.equal(catalog.run06.status, 'FIXTURE_ONLY_NOT_EXECUTED');
  assert.equal(catalog.run06.requiresPti, false);
  assert.ok(catalog.formulas.every((formula) => formula.ingredients.every((item) => item.internal_code.startsWith('MP-TEST-ONLY-'))));
  assert.equal(catalog.records.formula.code, catalog.formulas[0].code);
  assert.equal(catalog.records.materials, catalog.materials);
  assert.equal(catalog.bomItem.ptiFormulaSuffix, 'A');
  assert.deepEqual(v2.V2_INSERT_ALLOWLIST, [
    'material_codes', 'materials', 'formulas', 'formula_ingredients', 'pti_products', 'extrusoras_formulas', 'production_boms', 'production_bom_items',
  ]);
  assert.equal(Object.values(v2.EXPECTED_DELTA).reduce((sum, count) => sum + count, 0), 41);
  assert.equal(catalog.run01.syntheticMeasurementContract.measurement.kind, 'output');
  assert.equal(catalog.run01.syntheticMeasurementContract.physicalEvidence, false);
  assert.equal(catalog.run07.syntheticMeasurementContract.purgeWeightKg, 1.25);
  assert.equal(catalog.run07.syntheticMeasurementContract.purgePercentageDenominatorKg, 250);
  assert.equal(catalog.run07.syntheticMeasurementContract.estimatedIncomingMixTransitionScrapKg, 12.5);
  assert.equal(catalog.run07.status, 'FIXTURE_ONLY_NOT_EXECUTED');
});

test('RUN-06 formula C fixed compatibility admits only the authorized active EXT-02 and EXT-04 IDs', () => {
  const formula = { code: 'F-EXT-CUSTOM-TESTONLY-RUN06C-ABC123', extruder_assignment_mode: 'FIXED', allowed_extruders: [2, 4] };
  assert.equal(isClientFormulaAllowedOnMachine(formula, { id: 2, code: 'EXT-02', machine_number: 2, is_active: true, status: 'ACTIVE' }), true);
  assert.equal(isClientFormulaAllowedOnMachine(formula, { id: 4, code: 'EXT-04', machine_number: 4, is_active: true, status: 'ACTIVE' }), true);
  assert.equal(isClientFormulaAllowedOnMachine(formula, { id: 1, code: 'EXT-01', machine_number: 1, is_active: true, status: 'ACTIVE' }), false);
  assert.equal(isClientFormulaAllowedOnMachine(formula, { id: 5, code: 'EXT-05', machine_number: 5, is_active: true, status: 'ACTIVE' }), false);
});

test('v2 preflight serializes EXT-02 and EXT-04 identity from the exact queried machine rows', async () => {
  const catalog = v2.buildFixtureCatalog(EXECUTION_KEY);
  const family = { id: 11, code: 'TEST_ONLY_RUN16_FAMILY', is_active: true };
  const queried = [];
  const client = { async query(sql, params = []) {
    queried.push({ sql: String(sql), params });
    if (String(sql).includes('FROM public.material_families')) return { rowCount: 1, rows: [family] };
    if (String(sql).includes('FROM public.material_units')) return { rowCount: 1, rows: [{ id: 7, code: 'KG', is_active: true }] };
    if (String(sql).includes('FROM public.extruders WHERE id=$1')) return { rowCount: 1, rows: [{ id: 2, code: 'EXT-02', machine_number: 2, is_active: true, status: 'ACTIVE' }] };
    if (String(sql).includes('FROM public.extruders WHERE code=$1')) return { rowCount: 1, rows: [{ id: 4, code: 'EXT-04', machine_number: 4, is_active: true, status: 'ACTIVE' }] };
    if (String(sql).includes('FROM public.subareas')) return { rowCount: 1, rows: [{ id: 8, nomenclature: 'TR', is_active: true }] };
    if (String(sql).startsWith('SELECT id FROM public.')) return { rowCount: 0, rows: [] };
    throw new Error(`Unexpected mock SQL in offline reference preflight: ${sql}`);
  } };
  const references = await v2Seeder.assertReferencesAndCollisions(client, catalog, {
    extensionEvidence: { fixtureCatalog: { records: { family } }, catalogScope: { insertedRecordIds: { familyId: family.id } } },
  }, { unitId: 7, extruderId: 2 });
  assert.equal(references.extruderCode, 'EXT-02');
  assert.equal(references.run06DestinationExtruderCode, 'EXT-04');
  assert.equal(references.run06DestinationExtruderId, 4);
  assert.equal(references.subareaNomenclature, 'TR');
  assert.deepEqual(references.extruderIdsByMachineNumber, { 2: 2, 4: 4 });
  assert.ok(queried.some(({ params }) => params[0] === 'EXT-04' && params[1] === 4));
});

test('v2 chain accepts exact v1 bytes, target, historical root and row-level insert-only fingerprints', () => {
  const fixture = makeChainFixture();
  assert.equal(v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent, expectedInstanceId: INSTANCE_ID, validateParent: false }), true);
  assert.equal(v2.assertLiveFingerprintMatchesExtension(fixture.extension.finalOperatingFingerprint, fixture.extension), true);
});

test('v2 chain rejects changed parent bytes, target identity, unallowlisted deltas and changed historical row hashes', () => {
  const fixture = makeChainFixture();
  assert.throws(() => v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent,
    parentBytes: Buffer.from(`${fixture.parentBytes.toString('utf8')} `), expectedInstanceId: INSTANCE_ID, validateParent: false }),
  { code: 'V2_PARENT_SEAL_MISMATCH' });

  const wrongOriginalSeal = jsonClone(fixture.extension);
  wrongOriginalSeal.priorOperatingSeal = { fileSha256: hash('8') };
  assert.throws(() => v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent,
    extension: v2.sealExtension(wrongOriginalSeal), expectedInstanceId: INSTANCE_ID, validateParent: false }),
  { code: 'V2_PARENT_OPERATING_SEAL_MISMATCH' });

  const wrongTarget = jsonClone(fixture.extension);
  wrongTarget.target.instanceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const resealedTarget = v2.sealExtension(wrongTarget);
  assert.throws(() => v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent, extension: resealedTarget,
    expectedInstanceId: INSTANCE_ID, validateParent: false }), { code: 'V2_EXTENSION_TARGET_MISMATCH' });

  const wrongDelta = jsonClone(fixture.extension);
  wrongDelta.extensionEvidence.tableDeltas.materials += 1;
  assert.throws(() => v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent,
    extension: v2.sealExtension(wrongDelta), expectedInstanceId: INSTANCE_ID, validateParent: false }), { code: 'V2_DELTA_NOT_ALLOWLISTED' });

  const modifiedRows = jsonClone(fixture.extension);
  modifiedRows.extensionEvidence.rowTransitions[0].historicalV2BeforeRowHashes[0] = hash('9');
  assert.throws(() => v2.assertV2ExtensionChain({ ...fixture, parentArtifact: fixture.parent,
    extension: v2.sealExtension(modifiedRows), expectedInstanceId: INSTANCE_ID, validateParent: false }), { code: 'V2_ROW_TRANSITION_INVALID' });
});

test('chain reader returns null when no extension exists and rejects a v2 seal without v1 parent', () => {
  const localDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-v2-chain-'));
  try {
    assert.equal(v2.readAndVerifyExtensionChain({ localDataDir }), null);
    const directory = v2.getProtectedDirectory(localDataDir);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, v2.EXTENSION_FILE_NAME), '{}\n', { flag: 'wx' });
    assert.throws(() => v2.readAndVerifyExtensionChain({ localDataDir }), { code: 'V2_PARENT_SEAL_MISSING' });
  } finally {
    const root = path.join(localDataDir, 'TraceFlow');
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    fs.rmdirSync(localDataDir);
  }
});
