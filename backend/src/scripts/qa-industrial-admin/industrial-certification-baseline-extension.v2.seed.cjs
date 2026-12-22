'use strict';

// Optional TEST_ONLY v2 catalog extension. Never invoked by test suites.
// It uses one SERIALIZABLE transaction, explicit INSERTs, exact references,
// row-level fingerprint deltas, and a separate write-once protected seal.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const extension = require('./industrial-certification-baseline-extension.v2.cjs');
const parentExtension = require('./industrial-certification-baseline-extension.v1.cjs');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');

const HASH = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const TABLE_ALLOWLIST = new Set(extension.V2_INSERT_ALLOWLIST);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function protectedDirectory(localDataDir) {
  return extension.getProtectedDirectory(localDataDir);
}

function assertProtectedDirectory(directory, localDataDir) {
  const expected = path.resolve(protectedDirectory(localDataDir));
  let stat;
  try { stat = fs.lstatSync(directory); } catch { fail('PROTECTED_DIRECTORY_UNAVAILABLE', 'Protected QA artifact directory is unavailable.'); }
  const resolved = path.resolve(directory);
  const workspace = path.resolve(__dirname, '../../../..');
  if (!stat.isDirectory() || stat.isSymbolicLink() || resolved.toLowerCase() !== expected.toLowerCase() ||
      resolved.toLowerCase().startsWith(`${workspace.toLowerCase()}${path.sep.toLowerCase()}`) ||
      resolved.toLowerCase().split(path.sep).some((part) => part.toLowerCase() === 'onedrive')) {
    fail('PROTECTED_DIRECTORY_INVALID', 'V2 evidence must stay in protected LOCALAPPDATA\\TraceFlow\\qa-industrial outside Git and OneDrive.');
  }
}

function hashTableProjection(row, columns) {
  const projection = {};
  for (const column of columns) {
    const value = row[column];
    projection[column] = value instanceof Date ? value.toISOString() : value;
  }
  return HASH(Buffer.from(JSON.stringify(projection), 'utf8'));
}

function serializeFingerprint(fingerprint, rowHashes) {
  return {
    fingerprintVersion: fingerprint.fingerprintVersion,
    database: fingerprint.database,
    host: fingerprint.host,
    port: Number(fingerprint.port),
    masterTablesEvaluated: fingerprint.masterTablesEvaluated,
    totalMasterRows: fingerprint.totalMasterRows,
    globalMasterDataSha256: fingerprint.globalMasterDataSha256,
    tables: fingerprint.tables.map((table) => ({
      table: table.table,
      rowCount: table.rowCount,
      sha256: table.sha256,
      protectedColumns: table.protectedColumns || MASTER_DATA_TABLES.find((item) => item.table === table.table).immutableCols,
      rowHashes: rowHashes.get(table.table),
    })),
  };
}

async function snapshot(client, historicalBaseline) {
  const historical = await admin.fingerprintHistoricalV2(client, historicalBaseline);
  const historicalRows = await parentExtension.readRowHashSnapshots(client, MASTER_DATA_TABLES, { historical: true, historicalBaseline });
  const operational = await admin.fingerprintCandidateV3(client);
  const operationalRows = await parentExtension.readRowHashSnapshots(client, MASTER_DATA_TABLES);
  return {
    historicalV2: serializeFingerprint(historical, historicalRows), historicalRows,
    operationalV3: serializeFingerprint(operational, operationalRows), operationalRows,
  };
}

async function readGuardCount(client) {
  const result = await client.query(`SELECT COUNT(*)::INTEGER AS count FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname LIKE 'trg_qa_no_%'`);
  return Number(result.rows[0]?.count);
}

async function assertReferencesAndCollisions(client, catalog, v1Document, v1References) {
  const familyId = Number(v1Document.extensionEvidence?.catalogScope?.insertedRecordIds?.familyId);
  if (!Number.isSafeInteger(familyId) || familyId <= 0) fail('V2_PARENT_FAMILY_INVALID', 'V1 TEST_ONLY family ID is missing.');
  const family = v1Document.extensionEvidence.fixtureCatalog.records.family;
  const familyResult = await client.query('SELECT id,code,is_active FROM public.material_families WHERE id=$1 FOR SHARE', [familyId]);
  if (familyResult.rowCount !== 1 || familyResult.rows[0].code !== family.code || familyResult.rows[0].is_active !== true) {
    fail('V2_PARENT_FAMILY_INVALID', 'The exact active v1 TEST_ONLY family is not available.');
  }
  const unitId = Number(v1References.unitId);
  const unit = await client.query('SELECT id,code,is_active FROM public.material_units WHERE id=$1 FOR SHARE', [unitId]);
  if (unit.rowCount !== 1 || unit.rows[0].code !== 'KG' || unit.rows[0].is_active !== true) fail('V2_UNIT_REFERENCE_INVALID', 'The sealed active KG unit reference is missing.');
  const extruderId = Number(v1References.extruderId);
  const machine = await client.query('SELECT id,code,is_active,status,machine_number FROM public.extruders WHERE id=$1 FOR SHARE', [extruderId]);
  if (machine.rowCount !== 1 || machine.rows[0].code !== 'EXT-02' || machine.rows[0].machine_number !== 2 ||
      machine.rows[0].is_active !== true || machine.rows[0].status !== 'ACTIVE') fail('V2_EXTRUDER_REFERENCE_INVALID', 'The exact active EXT-02 reference is missing.');
  const destinationMachine = await client.query('SELECT id,code,is_active,status,machine_number FROM public.extruders WHERE code=$1 AND machine_number=$2 FOR SHARE', ['EXT-04', 4]);
  if (destinationMachine.rowCount !== 1 || Number(destinationMachine.rows[0].id) !== 4 || destinationMachine.rows[0].is_active !== true ||
      destinationMachine.rows[0].status !== 'ACTIVE') fail('V2_RUN06_DESTINATION_INVALID', 'RUN-06 requires the exact already-authorized active EXT-04 machine #4 reference.');
  const subarea = await client.query('SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature=$1 AND is_active=TRUE ORDER BY id FOR SHARE', ['TR']);
  if (!subarea.rowCount) fail('V2_SUBAREA_REFERENCE_INVALID', 'An active subareas.nomenclature=TR reference is required for the RUN01 TEST_ONLY BOM.');

  const collisionRows = [
    ...catalog.materials.flatMap((row) => [['material_codes', 'code', row.materialCode], ['materials', 'internal_code', row.internal_code]]),
    ...catalog.formulas.map((row) => ['formulas', 'code', row.code]),
    ...catalog.ptiProducts.map((row) => ['pti_products', 'code', row.code]),
    ['production_boms', 'code', catalog.bom.code],
  ];
  for (const [table, column, value] of collisionRows) {
    if (!TABLE_ALLOWLIST.has(table) || !/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(column)) fail('V2_COLLISION_CHECK_INVALID', 'V2 collision query escaped its table/column allowlist.');
    const collision = await client.query(`SELECT id FROM public."${table}" WHERE "${column}"=$1 ORDER BY id FOR UPDATE`, [value]);
    if (collision.rowCount) fail('V2_FIXTURE_IDENTITY_COLLISION', `V2 TEST_ONLY identity collision in ${table}.${column}; existing records are never reused.`);
  }
  return { familyId, unitId, unitCode: unit.rows[0].code, extruderId, extruderCode: machine.rows[0].code,
    extruderMachineNumber: Number(machine.rows[0].machine_number),
    run06DestinationExtruderCode: destinationMachine.rows[0].code,
    run06DestinationExtruderId: Number(destinationMachine.rows[0].id), run06DestinationExtruderMachineNumber: 4,
    extruderIdsByMachineNumber: { 2: extruderId, 4: Number(destinationMachine.rows[0].id) },
    subareaId: Number(subarea.rows[0].id), subareaNomenclature: subarea.rows[0].nomenclature };
}

async function insertFixtureCatalog(client, catalog, references) {
  const inserted = new Map(extension.V2_INSERT_ALLOWLIST.map((table) => [table, []]));
  const insert = async (table, sql, params) => {
    if (!TABLE_ALLOWLIST.has(table)) fail('V2_INSERT_ALLOWLIST_MISMATCH', `V2 insert attempted outside the explicit allowlist: ${table}.`);
    const result = await client.query(sql, params);
    if (result.rowCount !== 1) fail('V2_INSERT_ROW_COUNT_INVALID', `Expected one row inserted in ${table}.`);
    inserted.get(table).push(result.rows[0]);
    return result.rows[0];
  };

  const materials = [];
  for (const item of catalog.materials) {
    const materialCode = await insert('material_codes', `INSERT INTO public.material_codes
      (uuid,code,name,description,is_active,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), item.materialCode, item.name, `${catalog.namespace}; TEST_ONLY MP material code.`]);
    const material = await insert('materials', `INSERT INTO public.materials
      (uuid,family_id,material_code_id,internal_consecutive,internal_code,name,description,base_unit_id,stock_unit_id,
       traceability_level,minimum_stock,reorder_point,status,is_active,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,0,0,$10,TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), references.familyId, materialCode.id, item.internal_consecutive, item.internal_code, item.name,
      item.description, references.unitId, item.traceability_level, item.status]);
    materials.push({ item, materialCode, material });
  }

  const formulaRecords = [];
  for (const row of catalog.formulas) {
    const allowedExtruderIds = row.allowedExtruderMachineNumbers.map((machineNumber) => Number(references.extruderIdsByMachineNumber[machineNumber]));
    if (!Array.isArray(row.allowedExtruderMachineNumbers) || allowedExtruderIds.length < 1 ||
        allowedExtruderIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(allowedExtruderIds).size !== allowedExtruderIds.length ||
        (row.suffix === 'C' && JSON.stringify(row.allowedExtruderMachineNumbers) !== JSON.stringify([2, 4]))) {
      fail('V2_FORMULA_EXTRUDER_ALLOWLIST_INVALID', 'Each TEST_ONLY formula must use only its exact sealed, active machine references.');
    }
    const formula = await insert('formulas', `INSERT INTO public.formulas
      (code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,allowed_extruders,restricted_extruders,
       is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::json,'[]'::json,TRUE,1,'FIXED',NOW(),NOW()) RETURNING *`,
    [row.code, row.name, row.description, row.batch_size_kg, row.expected_yield_pieces, row.expected_yield_kg,
      JSON.stringify(allowedExtruderIds)]);
    const ingredients = [];
    for (const ingredient of row.ingredients) {
      const materialEntry = materials[ingredient.materialIndex - 1];
      if (!materialEntry || ingredient.internal_code !== materialEntry.item.internal_code || !ingredient.internal_code.startsWith('MP-')) {
        fail('V2_INGREDIENT_REFERENCE_INVALID', 'Each v2 ingredient must resolve by exact internal_code to its own MP-TEST_ONLY material.');
      }
      ingredients.push(await insert('formula_ingredients', `INSERT INTO public.formula_ingredients
        (formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
        VALUES($1,$2,NULL,$3,$4,$5,FALSE,'[]'::json,NOW(),NOW()) RETURNING *`,
      [formula.id, materialEntry.material.id, ingredient.quantity, ingredient.percentage, ingredient.unit]));
    }
    const ptiRow = catalog.ptiProducts.find((pti) => pti.formulaSuffix === row.suffix);
    let pti = null;
    if (ptiRow) {
      if (ptiRow.formulaCode !== row.code || ptiRow.telares_subarea_code !== 'TR') fail('V2_PTI_FORMULA_REFERENCE_INVALID', 'PTI is not bound to its exact formula and TR subarea contract.');
      pti = await insert('pti_products', `INSERT INTO public.pti_products
      (code,name,specifications,extrusion_machine_number,extrusion_machine_id,telares_subarea_code,tape_type,color,denier,
       tape_count,tape_count_tolerance,tape_width_mm,transformed_cost_index,unit_weight_kg,empty_spool_weight_kg,
       unit_weight_includes_spool_tare,unit_price,formula_id,material_id,is_active,created_at,updated_at)
      VALUES($1,$2,$3,2,$4,'TR',NULL,$5,NULL,NULL,10,NULL,1,$6,$7,TRUE,0,$8,NULL,TRUE,NOW(),NOW()) RETURNING *`,
      [ptiRow.code, ptiRow.name, ptiRow.specifications, references.extruderId, ptiRow.color, ptiRow.unit_weight_kg,
      ptiRow.empty_spool_weight_kg, formula.id]);
    }
    const matrices = [];
    for (const machineId of allowedExtruderIds) matrices.push(await insert('extrusoras_formulas', `INSERT INTO public.extrusoras_formulas
      (extruder_id,formula_id,is_allowed,notes,created_at,updated_at)
      VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *`,
    [machineId, formula.id, `${catalog.namespace}; fixed TEST_ONLY formula ${row.suffix} allowed only on sealed active machine ${machineId}.`]));
    formulaRecords.push({ row, formula, ingredients, pti, matrices });
  }

  const bomRow = catalog.bom;
  const bom = await insert('production_boms', `INSERT INTO public.production_boms
    (code,name,description,target_width_cm,target_weight_g_per_m,warp_density,weft_density,output_product_name,subarea_id,
     product_kind,output_color,output_width_value,output_width_unit,output_denier,tensile_strength_lb,units_per_pallet,
     packaging_type,output_weight_kg,is_provisional,expected_output_quantity,expected_output_unit,standard_output_meters,
     default_route,allowed_routes,ounces_yd2,fabric_type,tape_color,tape_denier,tape_width_mm,weft_denier,warp_denier,
     cost_transformation_index,general_considerations,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'ROLLO_TELA',$10,NULL,'CM',NULL,NULL,NULL,NULL,NULL,FALSE,$11,$12,$13,
      $14::json,$15::json,NULL,'TUBULAR','TEST_ONLY',NULL,NULL,NULL,NULL,1,$3,TRUE,NOW(),NOW()) RETURNING *`,
  [bomRow.code, bomRow.name, bomRow.description, bomRow.target_width_cm, bomRow.target_weight_g_per_m, bomRow.warp_density,
    bomRow.weft_density, bomRow.output_product_name, references.subareaId, bomRow.output_color, bomRow.expected_output_quantity,
    bomRow.expected_output_unit, bomRow.standard_output_meters, JSON.stringify(bomRow.default_route), JSON.stringify(bomRow.allowed_routes)]);
  const ptiA = formulaRecords.find((entry) => entry.row.suffix === 'A')?.pti;
  if (!ptiA || catalog.bomItem.ptiFormulaSuffix !== 'A') fail('V2_BOM_PTI_REFERENCE_INVALID', 'RUN01 BOM must use only the exact formula A TEST_ONLY PTI.');
  const bomItem = await insert('production_bom_items', `INSERT INTO public.production_bom_items
    (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,
     consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
    VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW()) RETURNING *`,
  [bom.id, catalog.bomItem.role, ptiA.id, catalog.bomItem.ratio_percentage, catalog.bomItem.consumption_g_per_m,
    catalog.bomItem.consumption_per_meter, catalog.bomItem.consumption_per_meter_unit, catalog.bomItem.required_quantity,
    catalog.bomItem.required_unit, catalog.bomItem.notes]);

  return {
    inserted,
    ids: {
      materialCodeIds: materials.map((entry) => Number(entry.materialCode.id)),
      materialIds: materials.map((entry) => Number(entry.material.id)),
      formulaIds: formulaRecords.map((entry) => Number(entry.formula.id)),
      ingredientIds: formulaRecords.flatMap((entry) => entry.ingredients.map((row) => Number(row.id))),
      ptiProductIds: formulaRecords.filter((entry) => entry.pti).map((entry) => Number(entry.pti.id)),
      extruderFormulaIds: formulaRecords.flatMap((entry) => entry.matrices.map((row) => Number(row.id))),
      bomId: Number(bom.id),
      bomItemId: Number(bomItem.id),
    },
  };
}

function projectionRows(inserted, historicalBaseline) {
  const result = new Map();
  for (const table of extension.V2_INSERT_ALLOWLIST) {
    const contract = MASTER_DATA_TABLES.find((item) => item.table === table);
    const historicalColumns = historicalBaseline.tables.find((item) => item.table === table)?.protectedColumns;
    const operationalColumns = contract?.immutableCols || contract?.protectedColumns;
    if (!contract || !Array.isArray(historicalColumns) || !Array.isArray(operationalColumns)) fail('V2_FINGERPRINT_COLUMNS_INVALID', `Fingerprint projection missing for ${table}.`);
    const rows = inserted.get(table) || [];
    result.set(table, { count: rows.length,
      historicalV2: rows.map((row) => hashTableProjection(row, historicalColumns)),
      operationalV3: rows.map((row) => hashTableProjection(row, operationalColumns)),
    });
  }
  return result;
}

function assertSnapshotDeltas(before, after, insertedRows) {
  const deltas = Object.fromEntries(extension.V2_INSERT_ALLOWLIST.map((table) => [table, insertedRows.get(table)?.count || 0]));
  const expected = extension.EXPECTED_DELTA;
  if (extension.canonicalJson(deltas) !== extension.canonicalJson(expected)) fail('V2_DELTA_NOT_ALLOWLISTED', 'Database insert counts differ from the exact v2 table allowlist.');
  for (const { table } of MASTER_DATA_TABLES) {
    const delta = expected[table] || 0;
    for (const [snapshotName, rowsName] of [['historicalV2', 'historicalRows'], ['operationalV3', 'operationalRows']]) {
      const beforeRows = before[rowsName].get(table);
      const afterRows = after[rowsName].get(table);
      const additions = parentExtension.subtractMultiset(afterRows, beforeRows, `v2.${snapshotName}.${table}`);
      const inserted = insertedRows.get(table)?.[snapshotName === 'historicalV2' ? 'historicalV2' : 'operationalV3'] || [];
      if (additions.length !== delta || extension.canonicalJson(additions) !== extension.canonicalJson([...inserted].sort())) {
        fail('V2_INSERT_ONLY_DELTA_INVALID', `V2 changed or omitted rows outside the exact inserted set at ${snapshotName}.${table}.`);
      }
    }
  }
  return deltas;
}

function buildExtensionDocument({ protectedEnv, parent, parentBytes, catalog, references, inserted, before, after, guardBefore, guardAfter, baseline }) {
  const rows = projectionRows(inserted.inserted, baseline);
  const tableDeltas = assertSnapshotDeltas(before, after, rows);
  const rowTransitions = MASTER_DATA_TABLES.map(({ table }) => {
    const v2Before = before.historicalRows.get(table);
    const v2After = after.historicalRows.get(table);
    const v3Before = before.operationalRows.get(table);
    const v3After = after.operationalRows.get(table);
    const row = rows.get(table) || { historicalV2: [], operationalV3: [] };
    return {
      table,
      historicalV2BeforeRowHashes: [...v2Before], historicalV2AfterRowHashes: [...v2After],
      historicalV2InsertedRowHashes: [...row.historicalV2].sort(),
      operationalV3BeforeRowHashes: [...v3Before], operationalV3AfterRowHashes: [...v3After],
      operationalV3InsertedRowHashes: [...row.operationalV3].sort(),
    };
  });
  const v1Doc = parent.document || parent;
  const fixtureCatalog = extension.assertFixtureCatalog(catalog);
  const doc = {
    format: extension.EXTENSION_FORMAT,
    contractVersion: extension.CONTRACT_VERSION,
    status: 'SEALED',
    sealedAt: new Date().toISOString(),
    target: { database: admin.TARGET.database, host: admin.TARGET.host, port: admin.TARGET.port,
      marker: admin.TARGET.marker, runtime: admin.TARGET.runtime, migrator: admin.TARGET.migrator,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID },
    fixtureNamespace: catalog.namespace,
    priorOperatingSeal: v1Doc.priorOperatingSeal,
    parentSeal: {
      fileName: parentExtension.EXTENSION_FILE_NAME,
      fileSha256: HASH(parentBytes), embeddedBytesSha256: HASH(parentBytes),
      payloadSha256: v1Doc.artifactSeal.payloadSha256,
      rawFileBase64: parentBytes.toString('base64'), document: v1Doc,
    },
    extensionEvidence: {
      contractVersion: extension.CONTRACT_VERSION,
      fixtureCatalog,
      parentFinalFingerprint: v1Doc.finalOperatingFingerprint,
      priorHistoricalBaseline: v1Doc.extensionEvidence.priorHistoricalBaseline,
      historicalV2: { before: before.historicalV2, after: after.historicalV2 },
      operationalV3: { before: before.operationalV3, after: after.operationalV3 },
      rowTransitions,
      tableDeltas,
      insertedRows: Object.fromEntries(MASTER_DATA_TABLES.map(({ table }) => {
        const row = rows.get(table) || { count: 0, historicalV2: [], operationalV3: [] };
        return [table, { insertedCount: row.count, historicalV2RowHashes: [...row.historicalV2].sort(), operationalV3RowHashes: [...row.operationalV3].sort() }];
      })),
      guards: { before: guardBefore, after: guardAfter },
      transaction: { isolation: 'SERIALIZABLE', committed: true, insertOnly: true, usedDelete: false,
        usedUpdate: false, usedTruncate: false, role: admin.TARGET.migrator, target: admin.TARGET.database },
      catalogScope: {
        insertedTables: [...extension.V2_INSERT_ALLOWLIST],
        references,
        insertedRecordIds: inserted.ids,
        run01: { status: 'FIXTURE_ONLY_NOT_EXECUTED', bomId: inserted.ids.bomId,
          ptiProductId: inserted.ids.ptiProductIds[0], formulaId: inserted.ids.formulaIds[0], fixtureNamespace: catalog.namespace,
          measurements: catalog.run01.syntheticMeasurementContract },
        run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: catalog.namespace,
          extruderId: references.extruderId, sourceFormulaId: inserted.ids.formulaIds[0], targetFormulaId: inserted.ids.formulaIds[1],
          sourcePtiProductId: inserted.ids.ptiProductIds[0], targetPtiProductId: inserted.ids.ptiProductIds[1],
          measurements: catalog.run07.syntheticMeasurementContract },
        run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: catalog.namespace,
          sourceExtruderId: references.extruderId, destinationExtruderId: references.run06DestinationExtruderId,
          formulaId: inserted.ids.formulaIds[2], allowedExtruderIds: [references.extruderId, references.run06DestinationExtruderId],
          requiresPti: false },
        materialClassifier: { rule: 'internal_code begins with MP-', materials: catalog.materials.map((row, index) => ({
          id: inserted.ids.materialIds[index], internal_code: row.internal_code, fixtureOnly: true,
        })) },
        noClientMaterialReferences: true,
      },
    },
    finalOperatingFingerprint: after.operationalV3,
  };
  return extension.sealExtension(doc);
}

function writeSealOnce(document, directory, localDataDir) {
  assertProtectedDirectory(directory, localDataDir);
  const file = path.join(directory, extension.EXTENSION_FILE_NAME);
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat) fail('V2_EXTENSION_SEAL_COLLISION', 'V2 extension seal already exists and is write-once.');
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return { file, fileSha256: HASH(bytes), writeOnce: true };
}

async function runBaselineExtensionV2({ executionKey, localDataDir = process.env.LOCALAPPDATA,
  directory = protectedDirectory(localDataDir), clientFactory = (config) => new Client(config) } = {}) {
  const catalog = extension.buildFixtureCatalog(executionKey);
  extension.assertFixtureCatalog(catalog);
  assertProtectedDirectory(directory, localDataDir);
  const outPath = path.join(directory, extension.EXTENSION_FILE_NAME);
  try { fs.lstatSync(outPath); fail('V2_EXTENSION_SEAL_COLLISION', 'Existing v2 extension is immutable and cannot be replaced.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const chain = extension.readAndVerifyExtensionChain({ localDataDir });
  if (!chain || chain.chainVersion !== 1) fail('V1_PARENT_SEAL_REQUIRED', 'A verified v1 extension must be present before a v2 append-only extension.');
  const parentFile = fs.readFileSync(parentExtension.getExtensionArtifactPath(directory));
  if (HASH(parentFile) !== chain.fileSha256) fail('V1_PARENT_SEAL_RACE', 'V1 parent changed after read-only chain verification.');
  const protectedEnv = transition.loadProtectedConfig(directory);
  if (chain.document.target.instanceId !== protectedEnv.DB_TEST_INSTANCE_ID) fail('V1_INSTANCE_MISMATCH', 'V1 parent instance differs from protected QA configuration.');
  const pinned = transition.loadPinnedBaseline(directory);
  const parentRefs = chain.document.extensionEvidence.catalogScope.resolvedReferenceIds;
  let client;
  let inTransaction = false;
  let committed = false;
  try {
    client = clientFactory(admin.connectionConfig(protectedEnv));
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    inTransaction = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-cert-baseline-extension-v2'))");
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    for (const { table } of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE ROW EXCLUSIVE MODE`);
    const guardBefore = Number((await client.query(`SELECT COUNT(*)::INTEGER AS count FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname LIKE 'trg_qa_no_%'`)).rows[0]?.count);
    if (guardBefore !== 60) fail('V2_GUARD_COUNT_MISMATCH', 'Expected exactly 60 active QA industrial guards before inserts.');
    const before = await snapshot(client, pinned.baseline);
    if (admin.compareFingerprint(before.operationalV3, chain.document.finalOperatingFingerprint).length ||
        admin.compareFingerprint(before.historicalV2, chain.document.extensionEvidence.historicalV2.after).length) {
      fail('V1_PARENT_FINGERPRINT_MISMATCH', 'Live fingerprints differ from the exact v1 final sealed reference.');
    }
    for (const { table } of MASTER_DATA_TABLES) {
      const sealedRows = chain.document.extensionEvidence.historicalV2.after.tables.find((row) => row.table === table.table)?.rowHashes;
      if (extension.canonicalJson(before.historicalRows.get(table.table)) !== extension.canonicalJson(sealedRows)) fail('V1_PARENT_ROW_HASH_MISMATCH', `Historical v1 row hashes differ at ${table.table}.`);
    }
    const references = await assertReferencesAndCollisions(client, catalog, chain.document, parentRefs);
    await parentExtension.assertInsertSchema(client);
    const inserted = await insertFixtureCatalog(client, catalog, references);
    const after = await snapshot(client, pinned.baseline);
    const rows = projectionRows(inserted.inserted, pinned.baseline);
    const tableDeltas = assertSnapshotDeltas(before, after, rows);
    const guardAfter = Number((await client.query(`SELECT COUNT(*)::INTEGER AS count FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname LIKE 'trg_qa_no_%'`)).rows[0]?.count);
    if (guardAfter !== 60) fail('V2_GUARD_COUNT_MISMATCH', 'Expected exactly 60 active QA industrial guards after inserts.');
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    const document = buildExtensionDocument({ protectedEnv, parent: chain, parentBytes: parentFile, catalog, references,
      inserted, before, after, guardBefore, guardAfter, baseline: pinned.baseline });
    extension.assertV2ExtensionChain({ parentArtifact: chain, parentBytes: parentFile, extension: document,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID });
    await client.query('COMMIT');
    inTransaction = false;
    committed = true;
    let output;
    try { output = writeSealOnce(document, directory, localDataDir); }
    catch (error) {
      const committedError = new Error(`V2 DB transaction committed but separate write-once seal creation failed: ${error.message}`);
      committedError.code = 'V2_EXTENSION_COMMITTED_SEAL_WRITE_FAILED';
      committedError.committed = true;
      throw committedError;
    }
    return { document, output, committed };
  } catch (error) {
    if (inTransaction && client?._connected) await client.query('ROLLBACK').catch(() => {});
    const safe = new Error(transition.redactCredentialValues(error.message, protectedEnv));
    safe.code = error.code;
    safe.committed = committed;
    throw safe;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
}

function parseCliArgs(args) {
  if (!Array.isArray(args) || args.length !== 3 || args[0] !== '--commit' || args[1] !== '--execution-key') {
    fail('CLI_ARGUMENTS_INVALID', 'Usage: node industrial-certification-baseline-extension.v2.seed.cjs --commit --execution-key <UUID>.');
  }
  return { executionKey: extension.normalizeExecutionKey(args[2]) };
}

if (require.main === module) {
  try {
    const { executionKey } = parseCliArgs(process.argv.slice(2));
    runBaselineExtensionV2({ executionKey }).then(({ document, output }) => {
      process.stdout.write(`${JSON.stringify({ extensionArtifact: output.file, extensionArtifactSha256: output.fileSha256,
        chainVersion: 2, v1ParentPreserved: true, delta: document.extensionEvidence.tableDeltas,
        guardsBefore: document.extensionEvidence.guards.before, guardsAfter: document.extensionEvidence.guards.after,
        run01: document.extensionEvidence.catalogScope.run01.status, run07: document.extensionEvidence.catalogScope.run07.status,
        run06: document.extensionEvidence.catalogScope.run06.status,
        fixtureNamespace: document.fixtureNamespace, writeOnce: true }, null, 2)}\n`);
    }).catch((error) => {
      process.stderr.write(`V2 QA extension failed closed (${error.code || 'CHECK_FAILED'}): ${transition.redactCredentialValues(error.message)}\n`);
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`V2 QA extension failed closed (${error.code || 'CHECK_FAILED'}): ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  assertProtectedDirectory,
  hashTableProjection,
  serializeFingerprint,
  snapshot,
  assertReferencesAndCollisions,
  insertFixtureCatalog,
  projectionRows,
  assertSnapshotDeltas,
  buildExtensionDocument,
  writeSealOnce,
  runBaselineExtensionV2,
  parseCliArgs,
};
