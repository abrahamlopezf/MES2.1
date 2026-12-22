'use strict';

// Optional explicit-commit v3 synthetic catalog extension seeder. It is never
// run by tests. It inserts only the exact TEST_ONLY rows in the sealed v3
// allowlist and never updates or deletes the v2 seal or existing records.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v2 = require('./industrial-certification-baseline-extension.v2.cjs');
const v2Seed = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const extension = require('./industrial-certification-baseline-extension.v3.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');

const HASH = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const HASH_PATTERN = /^[a-f0-9]{64}$/i;
const INSERT_TABLES = new Set(extension.INSERT_TABLE_ALLOWLIST);
const REQUIRED_COLUMNS = Object.freeze({
  material_codes: ['uuid', 'code', 'name', 'description', 'is_active', 'version', 'created_at', 'updated_at'],
  materials: ['uuid', 'family_id', 'material_code_id', 'internal_consecutive', 'internal_code', 'name', 'description',
    'base_unit_id', 'stock_unit_id', 'traceability_level', 'minimum_stock', 'reorder_point', 'status', 'is_active', 'version', 'created_at', 'updated_at'],
  formulas: ['code', 'name', 'description', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg', 'allowed_extruders',
    'restricted_extruders', 'is_active', 'cost_index', 'extruder_assignment_mode', 'created_at', 'updated_at'],
  formula_ingredients: ['formula_id', 'material_id', 'equivalence_tag_id', 'quantity', 'percentage', 'unit',
    'is_restricted_on_machine_4', 'restricted_machine_ids', 'created_at', 'updated_at'],
  extrusoras_formulas: ['extruder_id', 'formula_id', 'is_allowed', 'notes', 'created_at', 'updated_at'],
  pti_products: ['code', 'name', 'specifications', 'unit_weight_kg', 'unit_price', 'formula_id', 'material_id', 'is_active',
    'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code', 'tape_type', 'color', 'denier', 'tape_count',
    'tape_count_tolerance', 'tape_width_mm', 'transformed_cost_index', 'empty_spool_weight_kg',
    'unit_weight_includes_spool_tare', 'created_at', 'updated_at'],
  production_boms: ['code', 'name', 'description', 'subarea_id', 'product_kind', 'output_color', 'output_width_value',
    'output_width_unit', 'output_weight_kg', 'is_provisional', 'target_width_cm', 'target_weight_g_per_m',
    'output_product_name', 'expected_output_quantity', 'expected_output_unit', 'standard_output_meters',
    'default_route', 'allowed_routes', 'fabric_type', 'tape_color', 'is_active', 'created_at', 'updated_at'],
  production_bom_items: ['bom_id', 'role', 'pti_product_id', 'material_id', 'ratio_percentage', 'consumption_g_per_m',
    'consumption_per_meter', 'consumption_per_meter_unit', 'required_quantity', 'required_unit', 'notes', 'created_at', 'updated_at'],
  looms: ['code', 'name', 'model', 'type', 'rpm', 'status', 'current_bom_id', 'subarea_id', 'loom_number',
    'creel_capacity_spools', 'current_spools_count', 'current_wip_kg', 'total_rolls_produced', 'specifications',
    'supported_pti_types', 'supported_bom_ids', 'is_active', 'created_at', 'updated_at'],
});

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function protectedDirectory(localDataDir) {
  return v2.getProtectedDirectory(localDataDir);
}

function assertProtectedDirectory(directory, localDataDir) {
  v2Seed.assertProtectedDirectory(directory, localDataDir);
}

async function readGuardCount(client) {
  const result = await client.query(`SELECT COUNT(*)::INTEGER AS count FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname LIKE 'trg_qa_no_%'`);
  return Number(result.rows[0]?.count);
}

async function assertInsertSchema(client) {
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (!INSERT_TABLES.has(table)) fail('RUN06_V3_SCHEMA_ALLOWLIST_INVALID', `Schema check escaped its exact insert allowlist at ${table}.`);
    const result = await client.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1`, [table]);
    const columns = new Set(result.rows.map((row) => row.column_name));
    const missing = required.filter((column) => !columns.has(column));
    if (missing.length) fail('RUN06_V3_SCHEMA_UNSUPPORTED', `Required existing columns are absent from ${table}: ${missing.join(', ')}.`);
  }
  return true;
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.map(Number) : []; } catch { return []; }
  }
  return [];
}

async function assertParentReferences(client, parentDocument, catalog) {
  const refs = extension.getRun06V2References(parentDocument);
  const formulaResult = await client.query(`SELECT id,code,batch_size_kg,allowed_extruders,extruder_assignment_mode,is_active
    FROM public.formulas WHERE id=$1 FOR SHARE`, [refs.v2FormulaId]);
  const oldFormula = formulaResult.rows[0];
  if (formulaResult.rowCount !== 1 || oldFormula.code !== refs.v2FormulaCode || Number(oldFormula.batch_size_kg) !== 500 ||
      oldFormula.extruder_assignment_mode !== 'FIXED' || oldFormula.is_active !== true ||
      JSON.stringify(parseJsonArray(oldFormula.allowed_extruders)) !== JSON.stringify([refs.sourceExtruderId, refs.destinationExtruderId])) {
    fail('V3_PARENT_FORMULA_MISMATCH', 'The exact sealed v2 formula C and its fixed two-machine allowlist are unavailable.');
  }
  if (!Array.isArray(refs.materialIds) || refs.materialIds.length !== 6) fail('V3_PARENT_MATERIALS_MISMATCH', 'The exact six v2 material references are missing.');
  const materials = await client.query(`SELECT id,internal_code,is_active FROM public.materials WHERE id=ANY($1::integer[]) ORDER BY id FOR SHARE`, [refs.materialIds]);
  if (materials.rowCount !== 6 || materials.rows.some((row) => row.is_active !== true || !String(row.internal_code).startsWith('MP-TEST-ONLY-'))) {
    fail('V3_PARENT_MATERIALS_MISMATCH', 'The six exact active v2 TEST_ONLY material references are unavailable.');
  }
  const machines = await client.query(`SELECT id,code,machine_number,is_active,status FROM public.extruders
    WHERE id=ANY($1::integer[]) ORDER BY machine_number FOR SHARE`, [[refs.sourceExtruderId, refs.destinationExtruderId]]);
  if (machines.rowCount !== 2 ||
      !machines.rows.some((row) => Number(row.id) === refs.sourceExtruderId && row.code === 'EXT-02' && Number(row.machine_number) === 2 && row.is_active === true && row.status === 'ACTIVE') ||
      !machines.rows.some((row) => Number(row.id) === refs.destinationExtruderId && row.code === 'EXT-04' && Number(row.machine_number) === 4 && row.is_active === true && row.status === 'ACTIVE')) {
    fail('V3_MACHINE_REFERENCE_MISMATCH', 'The exact active EXT-02 and EXT-04 v2 references are unavailable.');
  }
  const subarea = await client.query(`SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature='TR' AND is_active=TRUE ORDER BY id LIMIT 1 FOR SHARE`);
  if (subarea.rowCount !== 1) fail('V3_SUBAREA_REFERENCE_MISMATCH', 'An active canonical subareas.nomenclature=TR reference is required by the PTI contract.');
  const familyResult = await client.query('SELECT id,code,is_active FROM public.material_families WHERE id=$1 FOR SHARE', [refs.familyId]);
  if (familyResult.rowCount !== 1 || familyResult.rows[0].is_active !== true) fail('V3_FAMILY_REFERENCE_MISMATCH', 'The exact active synthetic family referenced by v2 is unavailable.');
  const unitResult = await client.query('SELECT id,code,is_active FROM public.material_units WHERE id=$1 FOR SHARE', [refs.unitId]);
  if (unitResult.rowCount !== 1 || unitResult.rows[0].code !== 'KG' || unitResult.rows[0].is_active !== true) fail('V3_UNIT_REFERENCE_MISMATCH', 'The exact active KG unit referenced by v2 is unavailable.');

  const identities = [
    ...catalog.materials.flatMap((row) => [['material_codes', 'code', row.materialCode], ['materials', 'internal_code', row.internal_code]]),
    ...catalog.formulas.map((row) => ['formulas', 'code', row.code]),
    ...catalog.ptiProducts.map((row) => ['pti_products', 'code', row.code]),
    ['production_boms', 'code', catalog.run17.bom.code],
    ['looms', 'code', catalog.run17.loom.code],
  ];
  for (const [table, column, value] of identities) {
    const collision = await client.query(`SELECT id FROM public."${table}" WHERE "${column}"=$1 ORDER BY id FOR UPDATE`, [value]);
    if (collision.rowCount) fail('V3_IDENTITY_COLLISION', `Existing fixture identity collision in ${table}.${column}; rows are not reused.`);
  }
  return { ...refs, subareaId: Number(subarea.rows[0].id), familyId: refs.familyId, unitId: refs.unitId,
    extruderIdsByMachineNumber: refs.extruderIdsByMachineNumber };
}

async function insertFixture(client, catalog, references) {
  const inserted = new Map(extension.INSERT_TABLE_ALLOWLIST.map((table) => [table, []]));
  const insertOne = async (table, sql, params) => {
    if (!INSERT_TABLES.has(table)) fail('RUN06_V3_INSERT_ALLOWLIST_INVALID', `Insert attempted outside the exact v3 table allowlist: ${table}.`);
    const result = await client.query(sql, params);
    if (result.rowCount !== 1) fail('RUN06_V3_INSERT_COUNT_INVALID', `Expected exactly one insert into ${table}.`);
    inserted.get(table).push(result.rows[0]);
    return result.rows[0];
  };
  const materialEntries = [];
  for (const item of catalog.materials) {
    const materialCode = await insertOne('material_codes', `INSERT INTO public.material_codes
      (uuid,code,name,description,is_active,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), item.materialCode,
      item.name, `${catalog.fixtureNamespace}; TEST_ONLY material code; no customer equivalence.`]);
    const material = await insertOne('materials', `INSERT INTO public.materials
      (uuid,family_id,material_code_id,internal_consecutive,internal_code,name,description,base_unit_id,stock_unit_id,
       traceability_level,minimum_stock,reorder_point,status,is_active,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,0,0,'ACTIVE',TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), references.familyId,
      materialCode.id, item.internal_consecutive, item.internal_code,
      item.name, item.description, references.unitId, item.traceability_level]);
    materialEntries.push({ item, materialCode, material });
  }
  const materialIdByInternalCode = new Map(materialEntries.map(({ item, material }) => [item.internal_code, Number(material.id)]));
  const formulasByKey = new Map();
  const formulaRecords = [];
  for (const spec of catalog.formulas) {
    const allowedExtruderIds = spec.allowedExtruderMachineNumbers.map((number) => Number(references.extruderIdsByMachineNumber[number]));
    if (allowedExtruderIds.length !== spec.allowedExtruderMachineNumbers.length || allowedExtruderIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      fail('V3_FORMULA_MACHINE_REFERENCE_INVALID', 'Each formula must resolve only to the sealed existing extruder allowlist.');
    }
    const formula = await insertOne('formulas', `INSERT INTO public.formulas
      (code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,allowed_extruders,restricted_extruders,
       is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::json,'[]'::json,TRUE,$8,'FIXED',NOW(),NOW()) RETURNING *`,
    [spec.code, spec.name, spec.description, spec.batch_size_kg, spec.expected_yield_pieces, spec.expected_yield_kg,
      JSON.stringify(allowedExtruderIds), spec.cost_index]);
    formulasByKey.set(spec.formulaIdKey, formula);
    formulaRecords.push(formula);
  }
  const ingredients = [];
  for (const spec of catalog.ingredients) {
    const formula = formulasByKey.get(spec.formulaKey);
    const materialId = materialIdByInternalCode.get(spec.internal_code);
    if (!formula || !materialId || Number(spec.quantity) <= 0 || spec.unit !== 'KG') {
      fail('V3_INGREDIENT_BINDING_INVALID', 'Each recipe ingredient must link to its new formula and its scenario-isolated TEST_ONLY material.');
    }
    ingredients.push(await insertOne('formula_ingredients', `INSERT INTO public.formula_ingredients
      (formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
      VALUES($1,$2,NULL,$3,$4,$5,FALSE,'[]'::json,NOW(),NOW()) RETURNING *`,
    [formula.id, materialId, spec.quantity, spec.percentage, spec.unit]));
  }
  for (const formulaSpec of catalog.formulas) {
    const total = formulaSpec.ingredients.reduce((sum, row) => sum + Number(row.quantity), 0);
    if (total !== Number(formulaSpec.batch_size_kg)) fail('V3_MASS_BALANCE_INVALID', `${formulaSpec.formulaIdKey} recipe does not balance to its explicit batch size.`);
  }
  const matrices = [];
  for (const formulaSpec of catalog.formulas) {
    const formula = formulasByKey.get(formulaSpec.formulaIdKey);
    for (const machineNumber of formulaSpec.allowedExtruderMachineNumbers) {
      const machineId = Number(references.extruderIdsByMachineNumber[machineNumber]);
      matrices.push(await insertOne('extrusoras_formulas', `INSERT INTO public.extrusoras_formulas
        (extruder_id,formula_id,is_allowed,notes,created_at,updated_at)
        VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *`,
      [machineId, formula.id, `${catalog.fixtureNamespace}; TEST_ONLY fixed allowlist for ${formulaSpec.formulaIdKey} on EXT-0${machineNumber}.`]));
    }
  }
  const ptiRecords = [];
  for (const ptiSpec of catalog.ptiProducts) {
    const formula = ptiSpec.formulaIdKey ? formulasByKey.get(ptiSpec.formulaIdKey) : null;
    if ((ptiSpec.formulaIdKey && (!formula || formula.code !== ptiSpec.formulaCode)) ||
        (!ptiSpec.formulaIdKey && ptiSpec.formulaCode !== null)) {
      fail('V3_PTI_FORMULA_BINDING_INVALID', 'Each synthetic PTI must point to its exact unique formula, or be explicitly unlinked only when its TEST_ONLY contract allows it.');
    }
    ptiRecords.push(await insertOne('pti_products', `INSERT INTO public.pti_products
      (code,name,specifications,unit_weight_kg,unit_price,formula_id,material_id,is_active,extrusion_machine_number,
       extrusion_machine_id,telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,
       transformed_cost_index,empty_spool_weight_kg,unit_weight_includes_spool_tare,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,NULL,TRUE,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW(),NOW()) RETURNING *`,
    [ptiSpec.code, ptiSpec.name, ptiSpec.specifications, ptiSpec.unit_weight_kg, ptiSpec.unit_price, formula?.id ?? null,
      ptiSpec.extrusion_machine_number, ptiSpec.extrusion_machine_id, ptiSpec.telares_subarea_code, ptiSpec.tape_type, ptiSpec.color,
      ptiSpec.denier, ptiSpec.tape_count, ptiSpec.tape_count_tolerance, ptiSpec.tape_width_mm,
      ptiSpec.transformed_cost_index, ptiSpec.empty_spool_weight_kg, ptiSpec.unit_weight_includes_spool_tare]));
  }
  const ptiByCode = new Map(ptiRecords.map((row) => [row.code, row]));
  const insertBom = async (spec) => insertOne('production_boms', `INSERT INTO public.production_boms
    (code,name,description,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_weight_kg,is_provisional,
     target_width_cm,target_weight_g_per_m,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,
     default_route,allowed_routes,fabric_type,tape_color,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::json,$18::json,$19,$20,TRUE,NOW(),NOW()) RETURNING *`,
  [spec.code, spec.name, spec.description, references.subareaId, spec.product_kind, spec.output_color,
    spec.output_width_value, spec.output_width_unit, spec.output_weight_kg, spec.is_provisional, spec.target_width_cm,
    spec.target_weight_g_per_m, spec.output_product_name, spec.expected_output_quantity, spec.expected_output_unit,
    spec.standard_output_meters, JSON.stringify(spec.default_route), JSON.stringify(spec.allowed_routes), spec.fabric_type, spec.tape_color]);
  const run17Bom = await insertBom(catalog.run17.bom);
  const insertBomItem = async (bom, spec) => {
    const pti = ptiByCode.get(spec.ptiCode);
    if (!pti) fail('V3_BOM_PTI_REFERENCE_INVALID', 'Every synthetic BOM item must resolve to its exact newly inserted TEST_ONLY PTI.');
    return insertOne('production_bom_items', `INSERT INTO public.production_bom_items
      (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,
       consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW()) RETURNING *`,
    [bom.id, spec.role, pti.id, spec.material_id, spec.ratio_percentage, spec.consumption_g_per_m,
      spec.consumption_per_meter, spec.consumption_per_meter_unit, spec.required_quantity, spec.required_unit, spec.notes]);
  };
  const run17BomItem = await insertBomItem(run17Bom, catalog.run17.bomItem);
  const run17Loom = await insertOne('looms', `INSERT INTO public.looms
    (code,name,model,type,rpm,status,current_bom_id,subarea_id,loom_number,creel_capacity_spools,current_spools_count,
     current_wip_kg,total_rolls_produced,specifications,supported_pti_types,supported_bom_ids,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::json,$16::json,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.run17.loom.code, catalog.run17.loom.name, catalog.run17.loom.model, catalog.run17.loom.type,
    catalog.run17.loom.rpm, catalog.run17.loom.status, run17Bom.id, references.subareaId,
    catalog.run17.loom.loom_number, catalog.run17.loom.creel_capacity_spools, catalog.run17.loom.current_spools_count,
    catalog.run17.loom.current_wip_kg, catalog.run17.loom.total_rolls_produced, catalog.run17.loom.specifications,
    JSON.stringify([ptiByCode.get(catalog.run17.scannedPti.code).id, ptiByCode.get(catalog.run17.compatiblePti.code).id]),
    JSON.stringify([run17Bom.id])]);
  const insertedRecords = {
    materialCodes: materialEntries.map((entry) => entry.materialCode), materials: materialEntries.map((entry) => entry.material),
    formulas: formulaRecords, ingredients, matrices, ptiProducts: ptiRecords,
    productionBoms: [run17Bom], productionBomItems: [run17BomItem], looms: [run17Loom],
  };
  const insertedRecordIds = {
    materialCodeIds: insertedRecords.materialCodes.map((row) => Number(row.id)),
    materialIds: insertedRecords.materials.map((row) => Number(row.id)),
    formulaIds: insertedRecords.formulas.map((row) => Number(row.id)),
    ingredientIds: insertedRecords.ingredients.map((row) => Number(row.id)),
    extruderFormulaIds: insertedRecords.matrices.map((row) => Number(row.id)),
    ptiProductIds: insertedRecords.ptiProducts.map((row) => Number(row.id)),
    productionBomIds: insertedRecords.productionBoms.map((row) => Number(row.id)),
    productionBomItemIds: insertedRecords.productionBomItems.map((row) => Number(row.id)),
    loomIds: insertedRecords.looms.map((row) => Number(row.id)),
  };
  const materialByScenario = {
    run06: insertedRecordIds.materialIds.slice(0, 6), run07: insertedRecordIds.materialIds.slice(6, 12),
    run17: insertedRecordIds.materialIds.slice(12, 18),
  };
  const scenarios = {
    run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: catalog.fixtureNamespace,
      formulaId: insertedRecordIds.formulaIds[2], formulaCode: catalog.run06.formula.code,
      ptiProductId: insertedRecordIds.ptiProductIds[2], ptiCode: catalog.run06.pti.code,
      materialIds: materialByScenario.run06 },
    run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', executionKey: catalog.executionKey,
      fixtureNamespace: catalog.fixtureNamespace, extruderId: catalog.run07.extruderId, extruderCode: catalog.run07.extruderCode,
      source: { formulaId: insertedRecordIds.formulaIds[0], formulaCode: catalog.run07.source.formula.code,
        ptiProductId: insertedRecordIds.ptiProductIds[0], ptiCode: catalog.run07.source.pti.code,
        color: catalog.run07.source.pti.color, batchSizeKg: catalog.run07.source.batchSizeKg,
        containerCount: catalog.run07.source.containerCount, materialIds: materialByScenario.run07 },
      target: { formulaId: insertedRecordIds.formulaIds[1], formulaCode: catalog.run07.target.formula.code,
        ptiProductId: insertedRecordIds.ptiProductIds[1], ptiCode: catalog.run07.target.pti.code,
        color: catalog.run07.target.pti.color, batchSizeKg: catalog.run07.target.batchSizeKg,
        containerCount: catalog.run07.target.containerCount, materialIds: materialByScenario.run07 },
      references: { sourceFormulaId: insertedRecordIds.formulaIds[0], targetFormulaId: insertedRecordIds.formulaIds[1],
        sourcePtiProductId: insertedRecordIds.ptiProductIds[0], targetPtiProductId: insertedRecordIds.ptiProductIds[1],
        materialIds: materialByScenario.run07 },
      queueingPrerequisites: catalog.run07.queueingPrerequisites,
      syntheticMeasurementContract: catalog.run07.syntheticMeasurementContract },
    run17: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureId: catalog.run17.fixtureId, fixtureNamespace: catalog.run17.fixtureNamespace,
      scannedPtiProductId: Number(ptiByCode.get(catalog.run17.scannedPti.code).id),
      compatiblePtiProductId: Number(ptiByCode.get(catalog.run17.compatiblePti.code).id),
      formulaId: insertedRecordIds.formulaIds[3], formulaCode: catalog.run17.formula.code,
      materialIds: materialByScenario.run17,
      bomId: Number(run17Bom.id), bomItemId: Number(run17BomItem.id), loomId: Number(run17Loom.id),
      scannedPtiCode: catalog.run17.scannedPti.code, compatiblePtiCode: catalog.run17.compatiblePti.code,
      bomCode: catalog.run17.bom.code, loomCode: catalog.run17.loom.code,
      syntheticContract: catalog.run17.scenarioValues },
    run20: { status: 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX', fixtureId: catalog.run20.fixtureId,
      fixtureNamespace: catalog.run20.fixtureNamespace, syntheticContract: catalog.run20.scenarioValues },
  };
  return { inserted, insertedRecords, insertedRecordIds, scenarios, references };
}

function buildExtensionDocument({ protectedEnv, parent, parentBytes, catalog, references, inserted, before, after, guardBefore, guardAfter }) {
  const { tableDeltas, insertedHashes } = extension.assertSnapshotDeltas(before, after, inserted.inserted);
  const rowTransitions = MASTER_DATA_TABLES.map(({ table }) => {
    const historicalBefore = before.historicalRows.get(table);
    const historicalAfter = after.historicalRows.get(table);
    const operationalBefore = before.operationalRows.get(table);
    const operationalAfter = after.operationalRows.get(table);
    const row = insertedHashes.get(table) || { count: 0, historicalV2: [], operationalV3: [] };
    return {
      table,
      historicalV2BeforeRowHashes: [...historicalBefore],
      historicalV2AfterRowHashes: [...historicalAfter],
      historicalV2InsertedRowHashes: [...row.historicalV2],
      operationalV3BeforeRowHashes: [...operationalBefore],
      operationalV3AfterRowHashes: [...operationalAfter],
      operationalV3InsertedRowHashes: [...row.operationalV3],
    };
  });
  const insertedRows = Object.fromEntries(MASTER_DATA_TABLES.map(({ table }) => {
    const row = insertedHashes.get(table) || { count: 0, historicalV2: [], operationalV3: [] };
    return [table, { insertedCount: row.count, historicalV2RowHashes: [...row.historicalV2], operationalV3RowHashes: [...row.operationalV3] }];
  }));
  const parentDocument = parent.document;
  const document = {
    format: extension.EXTENSION_FORMAT,
    contractVersion: extension.CONTRACT_VERSION,
    status: 'SEALED',
    sealedAt: new Date().toISOString(),
    target: { database: admin.TARGET.database, host: admin.TARGET.host, port: admin.TARGET.port,
      marker: admin.TARGET.marker, runtime: admin.TARGET.runtime, migrator: admin.TARGET.migrator,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID },
    fixtureNamespace: catalog.fixtureNamespace,
    priorOperatingSeal: parentDocument.priorOperatingSeal,
    parentOperatingFingerprint: parentDocument.finalOperatingFingerprint,
    parentSeal: {
      fileName: v2.EXTENSION_FILE_NAME,
      fileSha256: HASH(parentBytes),
      embeddedBytesSha256: HASH(parentBytes),
      payloadSha256: parentDocument.artifactSeal.payloadSha256,
      rawFileBase64: parentBytes.toString('base64'),
      document: parentDocument,
    },
    extensionEvidence: {
      fixtureCatalog: catalog,
      parentFinalFingerprint: parentDocument.finalOperatingFingerprint,
      historicalV2: { before: before.historicalV2, after: after.historicalV2 },
      operationalV3: { before: before.operationalV3, after: after.operationalV3 },
      rowTransitions,
      tableDeltas,
      insertedTables: extension.INSERT_TABLE_ALLOWLIST.filter((table) => tableDeltas[table] > 0).sort(),
      insertedRows,
      insertedRecords: inserted.insertedRecords,
      insertedRecordIds: inserted.insertedRecordIds,
      scenarios: inserted.scenarios,
      fixtureOnly: true,
      guards: { before: guardBefore, after: guardAfter },
      transaction: { isolation: 'SERIALIZABLE', committed: true, insertOnly: true,
        usedUpdate: false, usedDelete: false, usedTruncate: false, role: admin.TARGET.migrator, target: admin.TARGET.database,
        exactInsertedCounts: { material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
          extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1 } },
      v2Preserved: { fileName: v2.EXTENSION_FILE_NAME, fileSha256: HASH(parentBytes), byteForByte: true, modified: false },
      v2FormulaCUnchanged: true,
      references,
    },
    finalOperatingFingerprint: after.operationalV3,
  };
  return extension.sealExtension(document);
}

function getPendingPaths(localDataDir) {
  const finalFile = extension.getV3ArtifactPath(localDataDir);
  return { finalFile, candidateFile: `${finalFile}.candidate`, journalFile: `${finalFile}.pending` };
}

function writeDurableExclusive(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readRegularLocalFile(file, { optional = false } = {}) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('V3_PENDING_ARTIFACT_INVALID', 'V3 pending evidence must be a regular, non-symlink file.');
  return fs.readFileSync(file);
}

function buildPendingJournal(document, candidateBytes) {
  return extension.sealExtension({
    format: 'traceflow-qa-industrial-v3-pending-seal-journal',
    contractVersion: 1,
    status: 'PREPARED_BEFORE_COMMIT_NOT_CERTIFICATION',
    createdAt: new Date().toISOString(),
    target: document.target,
    parentV2FileSha256: document.parentSeal.fileSha256,
    candidateFileName: extension.EXTENSION_FILE_NAME,
    candidateFileSha256: HASH(candidateBytes),
    candidateDocument: document,
  });
}

function writePendingArtifacts(document, directory, localDataDir) {
  assertProtectedDirectory(directory, localDataDir);
  const paths = getPendingPaths(localDataDir);
  for (const file of [paths.finalFile, paths.candidateFile, paths.journalFile]) {
    try { fs.lstatSync(file); fail('V3_PENDING_SEAL_COLLISION', 'A v3 seal, candidate, or pending journal already exists; no new QA writes are allowed.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const candidateBytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const journalBytes = Buffer.from(`${JSON.stringify(buildPendingJournal(document, candidateBytes), null, 2)}\n`, 'utf8');
  try {
    // The journal is written before the candidate so a crash at any point is
    // detectable. The database transaction has not committed yet.
    writeDurableExclusive(paths.journalFile, journalBytes);
    writeDurableExclusive(paths.candidateFile, candidateBytes);
  } catch (error) {
    for (const file of [paths.candidateFile, paths.journalFile]) {
      try { fs.unlinkSync(file); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') error.cleanupCode = cleanupError.code; }
    }
    throw error;
  }
  return { ...paths, candidateBytes, candidateFileSha256: HASH(candidateBytes), journalFileSha256: HASH(journalBytes) };
}

function readPendingJournalV3(localDataDir) {
  const paths = getPendingPaths(localDataDir);
  const journalBytes = readRegularLocalFile(paths.journalFile, { optional: true });
  if (!journalBytes) return null;
  let journal;
  try { journal = JSON.parse(journalBytes.toString('utf8')); }
  catch { fail('V3_PENDING_JOURNAL_INVALID', 'Pending v3 seal journal is not valid JSON.'); }
  if (journal.format !== 'traceflow-qa-industrial-v3-pending-seal-journal' || journal.contractVersion !== 1 ||
      journal.status !== 'PREPARED_BEFORE_COMMIT_NOT_CERTIFICATION' || !extension.verifyExtensionSeal(journal) ||
      journal.candidateFileName !== extension.EXTENSION_FILE_NAME ||
      !HASH_PATTERN.test(String(journal.candidateFileSha256 || '')) ||
      !journal.candidateDocument || !extension.verifyExtensionSeal(journal.candidateDocument)) {
    fail('V3_PENDING_JOURNAL_INVALID', 'Pending v3 journal seal or candidate contract is invalid.');
  }
  const candidateBytes = Buffer.from(`${JSON.stringify(journal.candidateDocument, null, 2)}\n`, 'utf8');
  if (HASH(candidateBytes) !== journal.candidateFileSha256 || journal.parentV2FileSha256 !== journal.candidateDocument.parentSeal?.fileSha256 ||
      journal.target?.instanceId !== journal.candidateDocument.target?.instanceId) {
    fail('V3_PENDING_CANDIDATE_MISMATCH', 'Pending candidate bytes, parent hash, or target identity differ from the journal.');
  }
  return { ...paths, journal, journalBytes, candidateBytes, candidateFileSha256: HASH(candidateBytes) };
}

function publishPendingCandidate(pending, localDataDir) {
  const directory = path.dirname(pending.finalFile);
  const existingFinal = readRegularLocalFile(pending.finalFile, { optional: true });
  if (existingFinal && HASH(existingFinal) !== pending.candidateFileSha256) {
    fail('V3_FINAL_SEAL_COLLISION', 'An unrelated v3 final seal exists; pending evidence is preserved.');
  }
  const existingCandidate = readRegularLocalFile(pending.candidateFile, { optional: true });
  if (existingCandidate && HASH(existingCandidate) !== pending.candidateFileSha256) {
    fail('V3_PENDING_CANDIDATE_MISMATCH', 'Pending candidate file does not match its durable journal.');
  }
  if (!existingCandidate) writeDurableExclusive(pending.candidateFile, pending.candidateBytes);
  if (!existingFinal) {
    try { fs.linkSync(pending.candidateFile, pending.finalFile); }
    catch (error) {
      const failure = new Error(`Committed v3 candidate remains recoverable at ${path.basename(pending.candidateFile)}; final seal publication failed (${error.code || 'filesystem error'}).`);
      failure.code = 'V3_COMMITTED_SEAL_PUBLICATION_PENDING';
      failure.committed = true;
      failure.candidateFile = pending.candidateFile;
      failure.journalFile = pending.journalFile;
      throw failure;
    }
  }
  const finalBytes = readRegularLocalFile(pending.finalFile);
  if (HASH(finalBytes) !== pending.candidateFileSha256) fail('V3_FINAL_SEAL_VERIFY_FAILED', 'Published v3 seal hash differs from its committed candidate.');
  const output = { file: pending.finalFile, fileSha256: HASH(finalBytes), writeOnce: true, publishedByHardLink: !existingFinal };
  for (const file of [pending.candidateFile, pending.journalFile]) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') {
      const failure = new Error(`V3 seal is published, but pending cleanup needs review (${error.code || 'filesystem error'}).`);
      failure.code = 'V3_SEAL_PUBLISHED_PENDING_CLEANUP';
      failure.committed = true;
      throw failure;
    } }
  }
  return output;
}

function pendingRecoveryStateMatches(snapshot, fingerprint) {
  if (!snapshot?.operationalV3 || admin.compareFingerprint(snapshot.operationalV3, fingerprint).length) return false;
  const expectedTables = new Map((fingerprint.tables || []).map((table) => [table.table, table]));
  return MASTER_DATA_TABLES.every(({ table }) => {
    const expected = expectedTables.get(table);
    const observed = snapshot.operationalRows?.get(table);
    return Boolean(expected && Array.isArray(expected.rowHashes) && Array.isArray(observed) &&
      extension.canonicalJson(observed) === extension.canonicalJson(expected.rowHashes));
  });
}

function classifyPendingRecoverySnapshot(snapshot, candidateDocument, parentDocument) {
  const before = candidateDocument?.extensionEvidence?.operationalV3?.before;
  const after = candidateDocument?.extensionEvidence?.operationalV3?.after;
  const parent = parentDocument?.finalOperatingFingerprint;
  if (!before || !after || !parent || extension.canonicalJson(before) !== extension.canonicalJson(parent)) {
    fail('V3_PENDING_PARENT_FINGERPRINT_INVALID', 'Pending v3 candidate does not bind its exact parent operational row hashes.');
  }
  if (pendingRecoveryStateMatches(snapshot, after)) return 'COMMITTED_POSTSTATE';
  if (pendingRecoveryStateMatches(snapshot, before) && pendingRecoveryStateMatches(snapshot, parent)) return 'ABORTED_NOT_COMMITTED';
  fail('V3_PENDING_LIVE_STATE_UNRECOGNIZED', 'Live protected rows match neither the complete pre-commit parent nor the committed v3 candidate; pending evidence was preserved.');
}

function recordAbortedPendingRecovery(pending, localDataDir, snapshot, guardCount) {
  const currentJournal = readRegularLocalFile(pending.journalFile);
  if (HASH(currentJournal) !== HASH(pending.journalBytes)) {
    fail('V3_PENDING_JOURNAL_CHANGED', 'Pending journal changed during read-only recovery; evidence was preserved.');
  }
  const currentCandidate = readRegularLocalFile(pending.candidateFile, { optional: true });
  if (currentCandidate && HASH(currentCandidate) !== pending.candidateFileSha256) {
    fail('V3_PENDING_CANDIDATE_MISMATCH', 'Pending candidate file differs from its journal; evidence was preserved.');
  }
  const recoveryDocument = extension.sealExtension({
    format: 'traceflow-qa-industrial-v3-recovery-record',
    contractVersion: 1,
    status: 'ABORTED_NOT_COMMITTED',
    target: pending.journal.target,
    parentV2FileSha256: pending.journal.parentV2FileSha256,
    candidateFileSha256: pending.candidateFileSha256,
    journalFileSha256: HASH(currentJournal),
    liveFingerprint: { globalMasterDataSha256: snapshot.operationalV3.globalMasterDataSha256,
      totalMasterRows: snapshot.operationalV3.totalMasterRows },
    rowHashesMatchedParent: true,
    activeGuards: guardCount,
    fixtureRowsPresent: false,
    removedPendingFiles: [path.basename(pending.candidateFile), path.basename(pending.journalFile)],
    recoveredAt: new Date().toISOString(),
  });
  const recoveryFile = `${pending.finalFile}.recovery.${pending.candidateFileSha256}.json`;
  const existingRecovery = readRegularLocalFile(recoveryFile, { optional: true });
  let recoveryBytes;
  if (existingRecovery) {
    let existing;
    try { existing = JSON.parse(existingRecovery.toString('utf8')); } catch { fail('V3_RECOVERY_RECORD_INVALID', 'Existing recovery record is not valid JSON.'); }
    const sameRecovery = extension.verifyExtensionSeal(existing) && existing.status === 'ABORTED_NOT_COMMITTED' &&
      existing.candidateFileSha256 === recoveryDocument.candidateFileSha256 &&
      existing.journalFileSha256 === recoveryDocument.journalFileSha256 &&
      existing.parentV2FileSha256 === recoveryDocument.parentV2FileSha256 &&
      extension.canonicalJson(existing.target) === extension.canonicalJson(recoveryDocument.target) &&
      extension.canonicalJson(existing.liveFingerprint) === extension.canonicalJson(recoveryDocument.liveFingerprint);
    if (!sameRecovery) fail('V3_RECOVERY_RECORD_COLLISION', 'Existing abort recovery record conflicts with the verified pending candidate.');
    recoveryBytes = existingRecovery;
  } else {
    recoveryBytes = Buffer.from(`${JSON.stringify(recoveryDocument, null, 2)}\n`, 'utf8');
    writeDurableExclusive(recoveryFile, recoveryBytes);
  }
  for (const file of [pending.candidateFile, pending.journalFile]) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') {
      const failure = new Error(`Verified aborted v3 pending artifact could not be fully removed (${error.code || 'filesystem error'}).`);
      failure.code = 'V3_ABORTED_PENDING_CLEANUP_FAILED';
      failure.candidateSha256 = pending.candidateFileSha256;
      failure.recoveryRecord = path.basename(recoveryFile);
      throw failure;
    } }
  }
  return { recoveryStatus: 'ABORTED_NOT_COMMITTED', recoveryFile, recoveryFileSha256: HASH(recoveryBytes),
    candidateFileSha256: pending.candidateFileSha256, parentV2FileSha256: pending.journal.parentV2FileSha256,
    activeGuards: guardCount, rowHashesMatchedParent: true, fixtureRowsPresent: false, discardedPendingArtifacts: true };
}

async function recoverPendingSealV3({ localDataDir = process.env.LOCALAPPDATA, clientFactory = (config) => new Client(config) } = {}) {
  const directory = protectedDirectory(localDataDir);
  assertProtectedDirectory(directory, localDataDir);
  const pending = readPendingJournalV3(localDataDir);
  if (!pending) fail('V3_PENDING_JOURNAL_MISSING', 'No pending v3 seal journal exists to recover.');
  const parent = v2.readAndVerifyExtensionChain({ localDataDir });
  if (!parent || parent.chainVersion !== 2) fail('V3_PARENT_REQUIRED', 'Pending v3 candidate requires its exact verified v2 parent chain.');
  const parentBytes = fs.readFileSync(parent.file);
  const protectedEnv = transition.loadProtectedConfig(directory);
  extension.assertV3ExtensionChain({ parentArtifact: parent, parentBytes, extension: pending.journal.candidateDocument,
    expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID });
  const journal = pending.journal;
  if (HASH(parentBytes) !== journal.parentV2FileSha256 || journal.target.instanceId !== protectedEnv.DB_TEST_INSTANCE_ID) {
    fail('V3_PENDING_TARGET_MISMATCH', 'Pending v3 candidate is not bound to this exact authorized instance and v2 seal.');
  }
  let client;
  let inTransaction = false;
  let liveSnapshot;
  let guardCount;
  try {
    client = clientFactory(admin.connectionConfig(protectedEnv));
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    inTransaction = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    guardCount = await readGuardCount(client);
    if (guardCount !== 60) fail('V3_PENDING_GUARD_MISMATCH', 'Exactly 60 active QA guards are required to recover a pending seal.');
    liveSnapshot = await v2Seed.snapshot(client, transition.loadPinnedBaseline(directory).baseline);
    await client.query('ROLLBACK');
    inTransaction = false;
  } catch (error) {
    if (inTransaction && client?._connected) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
  const recoveryState = classifyPendingRecoverySnapshot(liveSnapshot, journal.candidateDocument, parent.document);
  if (recoveryState === 'ABORTED_NOT_COMMITTED') {
    const output = recordAbortedPendingRecovery(pending, localDataDir, liveSnapshot, guardCount);
    return { document: journal.candidateDocument, output, committed: false, recovered: true };
  }
  extension.assertLiveFingerprintMatchesExtensionV3(liveSnapshot.operationalV3, journal.candidateDocument);
  const output = publishPendingCandidate(pending, localDataDir);
  return { document: journal.candidateDocument, output, committed: true, recovered: true };
}

async function runRun06FixtureExtensionV3({ localDataDir = process.env.LOCALAPPDATA, clientFactory = (config) => new Client(config) } = {}) {
  const directory = protectedDirectory(localDataDir);
  assertProtectedDirectory(directory, localDataDir);
  const paths = getPendingPaths(localDataDir);
  for (const [file, code, message] of [
    [paths.finalFile, 'V3_SEAL_COLLISION', 'V3 final seal already exists; no DB writes were attempted.'],
    [paths.candidateFile, 'V3_PENDING_CANDIDATE_PRESENT', 'A v3 candidate remains; recover or inspect it before any new QA write.'],
    [paths.journalFile, 'V3_PENDING_JOURNAL_PRESENT', 'A v3 pending journal remains; recover or inspect it before any new QA write.'],
  ]) {
    try { fs.lstatSync(file); fail(code, message); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  const parent = v2.readAndVerifyExtensionChain({ localDataDir });
  if (!parent || parent.chainVersion !== 2) fail('RUN06_V3_PARENT_REQUIRED', 'RUN-06 v3 requires the exact sealed v2 parent chain.');
  const parentBytes = fs.readFileSync(parent.file);
  if (HASH(parentBytes) !== parent.fileSha256) fail('RUN06_V3_PARENT_RACE', 'Sealed v2 parent changed after verification.');
  const catalog = extension.buildRun06FixtureCatalog(parent.document);
  extension.assertRun06FixtureCatalog(catalog, parent.document);
  const protectedEnv = transition.loadProtectedConfig(directory);
  if (parent.document.target?.instanceId !== protectedEnv.DB_TEST_INSTANCE_ID) fail('RUN06_V3_INSTANCE_MISMATCH', 'V2 parent belongs to another QA instance.');
  const pinned = transition.loadPinnedBaseline(directory);

  let client;
  let inTransaction = false;
  let committed = false;
  let rollbackConfirmed = false;
  let pendingArtifacts = null;
  try {
    client = clientFactory(admin.connectionConfig(protectedEnv));
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    inTransaction = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-cert-baseline-extension-v3'))");
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    for (const { table } of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE MODE`);
    const guardBefore = await readGuardCount(client);
    if (guardBefore !== 60) fail('RUN06_V3_GUARD_MISMATCH', 'Exactly 60 active industrial QA guard triggers are required before fixture insertion.');
    await assertInsertSchema(client);
    const before = await v2Seed.snapshot(client, pinned.baseline);
    if (admin.compareFingerprint(before.operationalV3, parent.document.finalOperatingFingerprint).length ||
        admin.compareFingerprint(before.historicalV2, parent.document.extensionEvidence.historicalV2.after).length) {
      fail('RUN06_V3_PARENT_FINGERPRINT_MISMATCH', 'Live pre-insert fingerprints differ from the exact v2 sealed candidate.');
    }
    for (const { table } of MASTER_DATA_TABLES) {
      const expectedHistorical = parent.document.extensionEvidence.historicalV2.after.tables.find((item) => item.table === table.table)?.rowHashes;
      const expectedOperational = parent.document.finalOperatingFingerprint.tables.find((item) => item.table === table.table)?.rowHashes;
      if (extension.canonicalJson(before.historicalRows.get(table.table)) !== extension.canonicalJson(expectedHistorical) ||
          extension.canonicalJson(before.operationalRows.get(table.table)) !== extension.canonicalJson(expectedOperational)) {
        fail('RUN06_V3_PARENT_ROW_HASH_MISMATCH', `Live row hashes differ from the exact v2 seal at ${table.table}.`);
      }
    }
    await assertInsertSchema(client);
    const references = await assertParentReferences(client, parent.document, catalog);
    const inserted = await insertFixture(client, catalog, references);
    const after = await v2Seed.snapshot(client, pinned.baseline);
    const { tableDeltas } = extension.assertSnapshotDeltas(before, after, inserted.inserted);
    const guardAfter = await readGuardCount(client);
    if (guardAfter !== 60) fail('RUN06_V3_GUARD_MISMATCH', 'Exactly 60 active industrial QA guard triggers are required after fixture insertion.');
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    const document = buildExtensionDocument({ protectedEnv, parent, parentBytes, catalog, references, inserted, before, after, guardBefore, guardAfter });
    extension.assertV3ExtensionChain({ parentArtifact: parent, parentBytes, extension: document,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID });
    pendingArtifacts = writePendingArtifacts(document, directory, localDataDir);
    await client.query('COMMIT');
    inTransaction = false;
    committed = true;
    const output = publishPendingCandidate(pendingArtifacts, localDataDir);
    return { document, output, committed };
  } catch (error) {
    if (inTransaction && client?._connected) {
      try {
        await client.query('ROLLBACK');
        inTransaction = false;
        rollbackConfirmed = true;
      } catch { rollbackConfirmed = false; }
    }
    if (pendingArtifacts && rollbackConfirmed && !committed) {
      for (const file of [pendingArtifacts.candidateFile, pendingArtifacts.journalFile]) {
        try { fs.unlinkSync(file); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') error.pendingCleanupCode = cleanupError.code; }
      }
    }
    const safe = new Error(transition.redactCredentialValues(error.message, protectedEnv));
    safe.code = error.code || 'RUN06_V3_CHECK_FAILED';
    safe.committed = committed;
    if (pendingArtifacts && committed && !fs.existsSync(paths.finalFile)) {
      safe.pendingJournal = path.basename(pendingArtifacts.journalFile);
      safe.recoveryCommand = 'node industrial-run06-fixture-extension.v3.seed.cjs --recover-seal';
    }
    throw safe;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
}

function parseCliArgs(args) {
  if (!Array.isArray(args) || args.length !== 1 || !['--commit', '--recover-seal'].includes(args[0])) {
    fail('RUN06_V3_CLI_ARGUMENTS_INVALID', 'Usage: node industrial-run06-fixture-extension.v3.seed.cjs --commit | --recover-seal');
  }
  return { commit: args[0] === '--commit', recoverSeal: args[0] === '--recover-seal' };
}

if (require.main === module) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const task = args.recoverSeal ? recoverPendingSealV3() : runRun06FixtureExtensionV3();
    task.then(({ document, output }) => {
      if (output.recoveryStatus === 'ABORTED_NOT_COMMITTED') {
        process.stdout.write(`${JSON.stringify({ recoveryStatus: output.recoveryStatus, recoveryArtifact: path.basename(output.recoveryFile),
          recoveryArtifactSha256: output.recoveryFileSha256, candidateSha256: output.candidateFileSha256,
          parentV2FileSha256: output.parentV2FileSha256, activeGuards: output.activeGuards,
          rowHashesMatchedParent: output.rowHashesMatchedParent, fixtureRowsPresent: output.fixtureRowsPresent,
          discardedPendingArtifacts: output.discardedPendingArtifacts, committed: false }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${JSON.stringify({ extensionArtifact: path.basename(output.file), extensionArtifactSha256: output.fileSha256,
        parentV2FileSha256: document.parentSeal.fileSha256, format: document.format,
        insertedCounts: document.extensionEvidence.transaction.exactInsertedCounts,
        tableDeltas: Object.fromEntries(Object.entries(document.extensionEvidence.tableDeltas).filter(([, count]) => count > 0)),
        guardsBefore: document.extensionEvidence.guards.before, guardsAfter: document.extensionEvidence.guards.after,
        historicalRows: document.extensionEvidence.historicalV2.after.totalMasterRows,
        v2PreservedByteForByte: document.extensionEvidence.v2Preserved.byteForByte,
        testOnly: true, writeOnce: true }, null, 2)}\n`);
    }).catch((error) => {
      process.stderr.write(`RUN-06 fixture extension v3 failed closed (${error.code || 'CHECK_FAILED'}): ${transition.redactCredentialValues(error.message)}\n`);
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`RUN-06 fixture extension v3 failed closed (${error.code || 'CHECK_FAILED'}): ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { assertInsertSchema, parseJsonArray, assertParentReferences, insertFixture, buildExtensionDocument,
  getPendingPaths, buildPendingJournal, writePendingArtifacts, readPendingJournalV3, publishPendingCandidate,
  pendingRecoveryStateMatches, classifyPendingRecoverySnapshot, recordAbortedPendingRecovery,
  recoverPendingSealV3, runRun06FixtureExtensionV3, parseCliArgs };
