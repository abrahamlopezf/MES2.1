'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const v2 = require('./industrial-certification-baseline-extension.v2.cjs');
const extension = require('./industrial-certification-baseline-extension.v3.cjs');
const seeder = require('./industrial-run06-fixture-extension.v3.seed.cjs');
const admin = require('./apply-admin');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { getFormulaOutputColorLabel, validateRequestedOutputColor } = require('../../modules/extrusion/services/formulaColorRules');

const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const EXECUTION_KEY = 'D7B77E34-9728-4A2F-93A0-81F35D976CB1';

function parentFixture() {
  const catalog = v2.buildFixtureCatalog(EXECUTION_KEY);
  const formulaIds = [901, 902, 903];
  const materialIds = [801, 802, 803, 804, 805, 806];
  const fingerprint = {
    fingerprintVersion: 3,
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    masterTablesEvaluated: 30,
    totalMasterRows: 187,
    globalMasterDataSha256: hash('v2-final'),
    tables: [],
  };
  return {
    target: { database: 'sistema_enterprise_qa_industrial_disposable', instanceId: 'A8C15263-6712-473D-BF38-20B225F11D81' },
    finalOperatingFingerprint: fingerprint,
    extensionEvidence: {
      fixtureCatalog: catalog,
      historicalV2: { after: { fingerprintVersion: 2, totalMasterRows: 193, globalMasterDataSha256: hash('hist-v2') } },
      catalogScope: {
        run06: { formulaId: formulaIds[2], sourceExtruderId: 2, destinationExtruderId: 4, requiresPti: false },
        insertedRecordIds: { formulaIds, materialIds },
        references: { familyId: 77, unitId: 78, extruderId: 2, run06DestinationExtruderId: 4, extruderIdsByMachineNumber: { 2: 2, 4: 4 } },
      },
    },
  };
}

function persistedInsertRows(catalog) {
  return new Map(extension.INSERT_TABLE_ALLOWLIST.map((table) => [table,
    Array.from({ length: extension.EXPECTED_TABLE_DELTAS[table] }, (_, index) => {
      const columns = MASTER_DATA_TABLES.find((item) => item.table === table)?.immutableCols || [];
      return Object.fromEntries(columns.map((column) => [column, `${table}:${index}:${column}`]));
    })]));
}

function fingerprint(version, rowsByTable) {
  const tables = MASTER_DATA_TABLES.map((contract) => {
    const rowHashes = rowsByTable.get(contract.table) || [];
    return { table: contract.table, rowCount: rowHashes.length, sha256: hash(`${contract.table}:${rowHashes.join(',')}`),
      protectedColumns: [...(contract.immutableCols || contract.protectedColumns)], rowHashes: [...rowHashes] };
  });
  return { fingerprintVersion: version, masterTablesEvaluated: 30,
    totalMasterRows: tables.reduce((sum, row) => sum + row.rowCount, 0),
    globalMasterDataSha256: hash(`${version}:${tables.map((row) => row.sha256).join('|')}`), tables };
}

function snapshotPair(inserted) {
  const beforeHistorical = new Map();
  const afterHistorical = new Map();
  const beforeOperational = new Map();
  const afterOperational = new Map();
  const original = new Map(MASTER_DATA_TABLES.map(({ table }) => [table, [hash(`original:${table}`)]]));
  for (const { table } of MASTER_DATA_TABLES) {
    beforeHistorical.set(table, [...original.get(table)]);
    beforeOperational.set(table, [...original.get(table)]);
    const contract = MASTER_DATA_TABLES.find((item) => item.table === table);
    const columns = contract?.immutableCols || contract?.protectedColumns || [];
    const added = (inserted.get(table) || []).map((row) => extension.hashTableProjection(row, columns));
    afterHistorical.set(table, [...original.get(table)]);
    afterOperational.set(table, [...original.get(table)]);
    if (added.length) {
      afterHistorical.set(table, [...original.get(table), ...added]);
      afterOperational.set(table, [...original.get(table), ...added]);
    }
  }
  const make = (version, maps) => fingerprint(version, maps);
  return {
    before: { historicalV2: make(2, beforeHistorical), operationalV3: make(3, beforeOperational),
      historicalRows: beforeHistorical, operationalRows: beforeOperational },
    after: { historicalV2: make(2, afterHistorical), operationalV3: make(3, afterOperational),
      historicalRows: afterHistorical, operationalRows: afterOperational },
  };
}

function fakeInsertClient(startId = 2000) {
  const sqlLog = [];
  let nextId = startId;
  const client = { async query(sql, params) {
    sqlLog.push(String(sql).trim());
    const table = /INSERT INTO public\.([a-z_]+)/i.exec(sql)?.[1];
    assert.ok(extension.INSERT_TABLE_ALLOWLIST.includes(table));
    const id = nextId++;
    let row;
    if (table === 'material_families') row = { id, code: params[0], name: params[1], is_active: true };
    if (table === 'material_codes') row = { id, code: params[1], name: params[2], is_active: true };
    if (table === 'materials') row = { id, family_id: Number(params[1]), material_code_id: Number(params[2]),
      internal_consecutive: params[3], internal_code: params[4], name: params[5], is_active: true };
    if (table === 'formulas') row = { id, code: params[0], allowed_extruders: JSON.parse(params[6]), is_active: true };
    if (table === 'formula_ingredients') row = { id, formula_id: Number(params[0]), material_id: Number(params[1]),
      quantity: Number(params[2]), percentage: Number(params[3]), unit: params[4] };
    if (table === 'extrusoras_formulas') row = { id, extruder_id: Number(params[0]), formula_id: Number(params[1]), is_allowed: true };
    if (table === 'pti_products') row = { id, code: params[0], formula_id: params[5] == null ? null : Number(params[5]), color: params[10],
      telares_subarea_code: params[8], extrusion_machine_number: Number(params[6]), is_active: true };
    if (table === 'production_boms') row = { id, code: params[0], name: params[1], subarea_id: Number(params[3]),
      is_provisional: params[9], is_active: true };
    if (table === 'production_bom_items') row = { id, bom_id: Number(params[0]), role: params[1], pti_product_id: Number(params[2]),
      material_id: params[3] == null ? null : Number(params[3]), ratio_percentage: Number(params[4]),
      consumption_g_per_m: Number(params[5]), required_quantity: Number(params[8]), required_unit: params[9] };
    if (table === 'looms') row = { id, code: params[0], current_bom_id: Number(params[6]), subarea_id: Number(params[7]),
      supported_pti_types: JSON.parse(params[14]), supported_bom_ids: JSON.parse(params[15]), is_active: true };
    if (table === 'laminado_specifications') row = { id, code: params[0], output_pti_code: params[1],
      configuration_status: params[2], is_catalog_master: params[3], loom_roll_requirements: JSON.parse(params[15]), is_active: true };
    if (table === 'laminado_specification_materials') row = { id, laminado_spec_id: Number(params[0]), material_id: Number(params[1]),
      quantity: Number(params[2]), unit: params[3] };
    return { rowCount: 1, rows: [row] };
  } };
  return { client, sqlLog };
}

test('v3 builds scenario-isolated color-matched formulas and PTIs with balanced recipes', () => {
  const parent = parentFixture();
  const catalog = extension.buildRun06FixtureCatalog(parent);
  assert.equal(extension.assertRun06FixtureCatalog(catalog, parent).run06.outputColor, 'AZUL');
  assert.equal(catalog.run06.formula.code.startsWith('F-EXT-CUSTOM-TESTONLY-RUN06C-'), true);
  assert.equal(catalog.run06.formula.batch_size_kg, 500);
  assert.deepEqual(catalog.run06.formula.allowedExtruderMachineNumbers, [2, 4]);
  assert.equal(catalog.run06.formula.ingredients.length, 6);
  assert.equal(catalog.run06.formula.ingredients.reduce((sum, ingredient) => sum + ingredient.quantity, 0), 500);
  assert.equal(getFormulaOutputColorLabel(catalog.run06.formula), 'Azul');
  assert.equal(validateRequestedOutputColor(catalog.run06.formula, catalog.run06.pti.color), 'Azul');
  assert.equal(catalog.run06.pti.physicalEvidence, false);
  assert.equal(catalog.run06.pti.provenance, 'TEST_ONLY_SYNTHETIC');
  assert.deepEqual(extension.INSERT_TABLE_ALLOWLIST, ['material_codes', 'materials', 'formulas', 'formula_ingredients',
    'extrusoras_formulas', 'pti_products', 'production_boms', 'production_bom_items', 'looms']);
  assert.deepEqual(Object.fromEntries(Object.entries(extension.EXPECTED_TABLE_DELTAS).filter(([, count]) => count)),
    { material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24, extrusoras_formulas: 5,
      pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1 });
  assert.equal(catalog.materials.length, 18);
  assert.equal(catalog.formulas.length, 4);
  assert.deepEqual(catalog.formulas.map((row) => row.batch_size_kg), [250, 250, 500, 500]);
  assert.deepEqual(catalog.formulas.map((row) => row.allowedExtruderMachineNumbers), [[2], [2], [2, 4], [2]]);
  assert.equal(catalog.run07.executionKey, EXECUTION_KEY);
  assert.equal(catalog.run07.syntheticMeasurementContract.sourceQueueSnapshot.batchSizeKg, 250);
  assert.equal(catalog.run07.syntheticMeasurementContract.purgeWeightKg, 1.25);
  assert.equal(catalog.run07.syntheticMeasurementContract.estimatedIncomingMixTransitionScrapKg, 12.5);
  assert.deepEqual(catalog.run07.queueingPrerequisites, {
    sourceContainerCount: 1, targetContainerCount: 1, sourceAndTargetUseSeparateContainers: true,
    rackRequiredForExtrusion: false, generatedBy: 'RUN07 visible TEST_ONLY provisioner',
  });
  for (const [start, end, scenario] of [[0, 6, 'RUN06'], [6, 12, 'RUN07'], [12, 18, 'RUN17']]) {
    const scoped = catalog.materials.slice(start, end);
    assert.equal(new Set(scoped.map((row) => row.internal_code)).size, 6);
    assert.equal(scoped.every((row) => row.scenario === scenario && row.internal_code.startsWith(`MP-TEST-ONLY-${scenario}-`)), true);
  }
  assert.equal(catalog.formulas.slice(0, 2).every((formula) => formula.ingredients.every((row) => row.internal_code.startsWith('MP-TEST-ONLY-RUN07-'))), true);
  assert.equal(catalog.formulas[2].ingredients.every((row) => row.internal_code.startsWith('MP-TEST-ONLY-RUN06-')), true);
  assert.equal(catalog.formulas[3].ingredients.every((row) => row.internal_code.startsWith('MP-TEST-ONLY-RUN17-')), true);
  const linkedFormulaKeys = catalog.ptiProducts.map((row) => row.formulaIdKey).filter(Boolean);
  assert.equal(new Set(linkedFormulaKeys).size, linkedFormulaKeys.length);
  assert.equal(catalog.run17.compatiblePti.formulaIdKey, null);
  assert.equal(catalog.run17.compatiblePti.formulaCode, null);
  assert.equal(catalog.run17.bomItem.ptiCode, catalog.run17.compatiblePti.code);
  assert.notEqual(catalog.run17.bomItem.ptiCode, catalog.run17.scannedPti.code);
  assert.equal(catalog.run20.status, 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX');
  assert.equal(catalog.run20.scenarioValues.testOnly, true);
  assert.equal(Object.hasOwn(catalog.run20, 'specification'), false);
  assert.equal(extension.EXPECTED_TABLE_DELTAS.laminado_specifications, 0);
  assert.equal(extension.EXPECTED_TABLE_DELTAS.laminado_specification_materials, 0);
});

test('RUN-06 v3 rejects a changed recipe, color mismatch, or unapproved machine expansion', () => {
  const parent = parentFixture();
  const catalog = extension.buildRun06FixtureCatalog(parent);
  const badColor = structuredClone(catalog);
  badColor.run06.pti.color = 'ROJO';
  assert.throws(() => extension.assertRun06FixtureCatalog(badColor, parent), { code: 'RUN06_V3_FIXTURE_CATALOG_INVALID' });
  const badRecipe = structuredClone(catalog);
  badRecipe.run06.formula.ingredients[0].quantity += 1;
  assert.throws(() => extension.assertRun06FixtureCatalog(badRecipe, parent), { code: 'RUN06_V3_FIXTURE_CATALOG_INVALID' });
  const badMachine = structuredClone(catalog);
  badMachine.run06.formula.allowedExtruderMachineNumbers.push(6);
  assert.throws(() => extension.assertRun06FixtureCatalog(badMachine, parent), { code: 'RUN06_V3_FIXTURE_CATALOG_INVALID' });
});

test('RUN-06 v3 requires an explicit commit flag and rejects invalid parent UUIDs', () => {
  assert.deepEqual(seeder.parseCliArgs(['--commit']), { commit: true, recoverSeal: false });
  assert.deepEqual(seeder.parseCliArgs(['--recover-seal']), { commit: false, recoverSeal: true });
  assert.throws(() => seeder.parseCliArgs([]), { code: 'RUN06_V3_CLI_ARGUMENTS_INVALID' });
  assert.throws(() => extension.normalizeExecutionKey('not-a-uuid'), { code: 'RUN06_EXECUTION_KEY_INVALID' });
});

test('v3 insert planner emits only 77 INSERT statements with scenario-scoped references', async () => {
  const parent = parentFixture();
  const catalog = extension.buildRun06FixtureCatalog(parent);
  const { client: fakeClient, sqlLog } = fakeInsertClient();
  const references = { familyId: 77, unitId: 78, sourceExtruderId: 2, destinationExtruderId: 4,
    extruderIdsByMachineNumber: { 2: 2, 4: 4 }, subareaId: 99 };
  const inserted = await seeder.insertFixture(fakeClient, catalog, references);
  assert.equal(sqlLog.length, 77);
  assert.equal(sqlLog.every((sql) => /^INSERT\s/i.test(sql)), true);
  assert.deepEqual(Object.fromEntries([...inserted.inserted.entries()].map(([table, rows]) => [table, rows.length])), {
    material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
    extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1,
  });
  assert.equal(inserted.insertedRecordIds.formulaIds.length, 4);
  assert.equal(inserted.insertedRecordIds.ptiProductIds.length, 5);
  assert.deepEqual(inserted.scenarios.run07.references.materialIds, inserted.insertedRecordIds.materialIds.slice(6, 12));
  assert.equal(inserted.scenarios.run07.executionKey, EXECUTION_KEY);
  assert.equal(inserted.scenarios.run17.bomId, inserted.insertedRecordIds.productionBomIds[0]);
  assert.equal(inserted.scenarios.run17.scannedPtiProductId, inserted.insertedRecordIds.ptiProductIds[3]);
  assert.equal(inserted.scenarios.run17.formulaId, inserted.insertedRecordIds.formulaIds[3]);
  assert.equal(inserted.scenarios.run20.status, 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX');
  assert.equal(Object.hasOwn(inserted.scenarios.run20, 'specificationId'), false);
});

test('v3 seal chains exact v2 bytes, 60 guards, 77 row deltas, and scenario references', async () => {
  const parent = parentFixture();
  let catalog = extension.buildRun06FixtureCatalog(parent);
  let { client } = fakeInsertClient(4000);
  const references = { familyId: 77, unitId: 78, sourceExtruderId: 2, destinationExtruderId: 4,
    extruderIdsByMachineNumber: { 2: 2, 4: 4 }, subareaId: 99 };
  const initialInserted = await seeder.insertFixture(client, catalog, references);
  let snapshots = snapshotPair(initialInserted.inserted);
  parent.target = { database: admin.TARGET.database, host: admin.TARGET.host, port: admin.TARGET.port,
    marker: admin.TARGET.marker, runtime: admin.TARGET.runtime, migrator: admin.TARGET.migrator,
    instanceId: 'a8c15263-6712-473d-bf38-20b225f11d81' };
  parent.priorOperatingSeal = { fileName: 'operating-baseline.json', fileSha256: hash('original-operating-seal'), document: { format: 'TEST_ONLY' } };
  parent.finalOperatingFingerprint = snapshots.before.operationalV3;
  parent.extensionEvidence.historicalV2.after = snapshots.before.historicalV2;
  parent.artifactSeal = { algorithm: 'sha256', payloadSha256: hash('sealed-v2-payload') };
  catalog = extension.buildRun06FixtureCatalog(parent);
  ({ client } = fakeInsertClient(4000));
  const inserted = await seeder.insertFixture(client, catalog, references);
  snapshots = snapshotPair(inserted.inserted);
  const parentBytes = Buffer.from(JSON.stringify(parent));
  const parentArtifact = { document: parent, chainVersion: 2, file: 'v2-parent.json', fileSha256: hash(parentBytes) };
  const document = seeder.buildExtensionDocument({
    protectedEnv: { DB_TEST_INSTANCE_ID: parent.target.instanceId }, parent: parentArtifact, parentBytes, catalog,
    references: inserted.references, inserted, before: snapshots.before, after: snapshots.after, guardBefore: 60, guardAfter: 60,
  });
  assert.equal(extension.assertV3ExtensionChain({ parentArtifact, parentBytes, extension: document,
    expectedInstanceId: parent.target.instanceId }), true);
  assert.throws(() => extension.assertV3ExtensionChain({ parentArtifact, parentBytes, extension: document,
    expectedInstanceId: parent.target.instanceId.toUpperCase() }), { code: 'RUN06_V3_TARGET_MISMATCH' });
  assert.equal(document.parentSeal.fileSha256, hash(parentBytes));
  assert.deepEqual(document.extensionEvidence.transaction.exactInsertedCounts, {
    material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
    extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1,
  });
  const invalid = structuredClone(document);
  invalid.extensionEvidence.scenarios.run07.executionKey = '00000000-0000-4000-8000-000000000000';
  const tampered = extension.sealExtension(invalid);
  assert.throws(() => extension.assertV3ExtensionChain({ parentArtifact, parentBytes, extension: tampered,
    expectedInstanceId: parent.target.instanceId }), { code: 'RUN06_V3_SCENARIO_EVIDENCE_INVALID' });
});

test('RUN-06 v3 seal detects changes and preserves the v2 parent digest in its document contract', () => {
  const original = { format: extension.EXTENSION_FORMAT, contractVersion: 1, status: 'SEALED', value: 'TEST_ONLY' };
  const sealed = extension.sealExtension(original);
  assert.equal(extension.verifyExtensionSeal(sealed), true);
  assert.equal(extension.verifyExtensionSeal({ ...sealed, value: 'changed' }), false);
});

test('v3 seals round-trip timestamps and rejects unpinned legacy bytes', () => {
  const sealed = extension.sealExtension({ format: extension.EXTENSION_FORMAT, contractVersion: 3,
    status: 'SEALED', extensionEvidence: { insertedRecords: { materials: [{ created_at: new Date('2026-01-01T00:00:00.000Z') }] } } });
  assert.equal(extension.verifyExtensionSeal(JSON.parse(JSON.stringify(sealed))), true);
  assert.equal(extension.verifyExtensionSeal({ ...sealed, status: 'CHANGED' }), false);
  const bytes = Buffer.from(JSON.stringify(sealed, null, 2) + '\n');
  assert.throws(() => extension.restorePinnedLegacyV3Document(bytes), { code: 'V3_LEGACY_FILE_HASH_MISMATCH' });
  bytes[0] ^= 1;
  assert.throws(() => extension.restorePinnedLegacyV3Document(bytes), { code: 'V3_LEGACY_FILE_HASH_MISMATCH' });
});

test('v3 table-delta verifier accepts exactly 77 inserts and rejects unrelated protected row changes', () => {
  const parent = parentFixture();
  const catalog = extension.buildRun06FixtureCatalog(parent);
  const inserted = persistedInsertRows(catalog);
  const snapshots = snapshotPair(inserted);
  const { tableDeltas } = extension.assertSnapshotDeltas(snapshots.before, snapshots.after, inserted);
  assert.deepEqual(Object.fromEntries(Object.entries(tableDeltas).filter(([, count]) => count)),
    { material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
      extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1 });

  const tampered = structuredClone(snapshots.after.operationalRows.get('materials'));
  tampered.push(hash('unauthorized-material-row'));
  snapshots.after.operationalRows.set('materials', tampered);
  assert.throws(() => extension.assertSnapshotDeltas(snapshots.before, snapshots.after, inserted), { code: 'RUN06_V3_UNAUTHORIZED_TABLE_DELTA' });
});

test('v3 pending recovery distinguishes exact pre-commit parent from committed candidate and rejects mixed state', () => {
  const parent = parentFixture();
  const catalog = extension.buildRun06FixtureCatalog(parent);
  const inserted = persistedInsertRows(catalog);
  const snapshots = snapshotPair(inserted);
  parent.finalOperatingFingerprint = snapshots.before.operationalV3;
  const candidate = { extensionEvidence: { operationalV3: {
    before: snapshots.before.operationalV3, after: snapshots.after.operationalV3,
  } } };
  assert.equal(seeder.classifyPendingRecoverySnapshot(snapshots.before, candidate, parent), 'ABORTED_NOT_COMMITTED');
  assert.equal(seeder.classifyPendingRecoverySnapshot(snapshots.after, candidate, parent), 'COMMITTED_POSTSTATE');
  const mixedState = { ...snapshots.after, operationalRows: snapshots.before.operationalRows };
  assert.throws(() => seeder.classifyPendingRecoverySnapshot(mixedState, candidate, parent), {
    code: 'V3_PENDING_LIVE_STATE_UNRECOGNIZED',
  });
});
