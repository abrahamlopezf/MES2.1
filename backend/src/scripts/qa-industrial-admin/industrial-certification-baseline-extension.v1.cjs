'use strict';

// Versioned, insert-only TEST_ONLY Master Data extension for the isolated
// industrial QA target. This command is never called by unit/E2E test suites.
// It preserves the original historical baseline and the existing operating
// seal, then writes a separate write-once extension artifact after COMMIT.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const operating = require('./seal-operating-baseline');
const {
  MASTER_DATA_TABLES,
  HISTORICAL_BASELINE_REFERENCE,
  assertRequiredFingerprintColumns,
} = require('../master-data-fingerprint');

const CONTRACT_VERSION = 1;
const EXTENSION_FORMAT = 'traceflow-qa-industrial-operating-master-data-baseline-extension';
const EXTENSION_FILE_NAME = 'master-data-baseline-v3-operational-extension-v1.json';
const EXTENSION_NAMESPACE_PREFIX = 'TFQA-CERT-EXT-V1';
const TRANSACTION_SQL = 'BEGIN ISOLATION LEVEL SERIALIZABLE';
const INSERT_TABLE_ALLOWLIST = Object.freeze([
  'material_families',
  'material_codes',
  'materials',
  'formulas',
  'formula_ingredients',
  'pti_products',
  'extrusoras_formulas',
  'production_boms',
  'production_bom_items',
  'laminado_specifications',
  'laminado_specification_materials',
]);
const EXPECTED_DELTA = Object.freeze({
  material_families: 1,
  material_codes: 1,
  materials: 1,
  formulas: 1,
  formula_ingredients: 1,
  pti_products: 2,
  extrusoras_formulas: 1,
  production_boms: 1,
  production_bom_items: 1,
  laminado_specifications: 1,
  laminado_specification_materials: 1,
});
const REQUIRED_REFERENCE_UNIT = Object.freeze({ code: 'KG' });
const EXTRUDER_MACHINE_NUMBER = 2;
const SYNTHETIC_MIX_KG = 500;
const SYNTHETIC_ROLL_WIDTH_CM = 50;
const SYNTHETIC_ROLL_WEIGHT_G_PER_M = 65;
const SYNTHETIC_CONSUMPTION_G_PER_M = 65;
const SYNTHETIC_OUTPUT_METERS = 100;
const SYNTHETIC_SPEC_RECIPE_KG = 1;
const SYNTHETIC_MAX_OUTPUTS_PER_INPUT = 2;
const SYNTHETIC_EXTRUSION_PTI_GROSS_WEIGHT_KG = 1;
const SYNTHETIC_EXTRUSION_PTI_TARE_KG = 0.1;
const INSERT_REQUIRED_COLUMNS = Object.freeze({
  material_families: ['uuid', 'code', 'name', 'description', 'is_active', 'version', 'created_at', 'updated_at'],
  material_codes: ['uuid', 'code', 'name', 'description', 'is_active', 'version', 'created_at', 'updated_at'],
  materials: ['uuid', 'family_id', 'material_code_id', 'internal_consecutive', 'internal_code', 'name', 'description',
    'base_unit_id', 'stock_unit_id', 'traceability_level', 'minimum_stock', 'reorder_point', 'status', 'is_active', 'version', 'created_at', 'updated_at'],
  formulas: ['code', 'name', 'description', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg',
    'allowed_extruders', 'restricted_extruders', 'is_active', 'cost_index', 'extruder_assignment_mode', 'created_at', 'updated_at'],
  formula_ingredients: ['formula_id', 'material_id', 'equivalence_tag_id', 'quantity', 'percentage', 'unit',
    'is_restricted_on_machine_4', 'restricted_machine_ids', 'created_at', 'updated_at'],
  pti_products: ['code', 'name', 'specifications', 'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code',
    'tape_type', 'color', 'denier', 'tape_count', 'tape_count_tolerance', 'tape_width_mm', 'transformed_cost_index',
    'unit_weight_kg', 'empty_spool_weight_kg', 'unit_weight_includes_spool_tare', 'unit_price', 'formula_id', 'material_id', 'is_active', 'created_at', 'updated_at'],
  extrusoras_formulas: ['extruder_id', 'formula_id', 'is_allowed', 'notes', 'created_at', 'updated_at'],
  production_boms: ['code', 'name', 'description', 'target_width_cm', 'target_weight_g_per_m', 'warp_density', 'weft_density',
    'output_product_name', 'subarea_id', 'product_kind', 'output_color', 'output_width_value', 'output_width_unit', 'output_denier',
    'tensile_strength_lb', 'units_per_pallet', 'packaging_type', 'output_weight_kg', 'is_provisional', 'expected_output_quantity',
    'expected_output_unit', 'standard_output_meters', 'default_route', 'allowed_routes', 'ounces_yd2', 'fabric_type', 'tape_color',
    'tape_denier', 'tape_width_mm', 'weft_denier', 'warp_denier', 'cost_transformation_index', 'general_considerations', 'is_active', 'created_at', 'updated_at'],
  production_bom_items: ['bom_id', 'role', 'pti_product_id', 'material_id', 'ratio_percentage', 'consumption_g_per_m',
    'consumption_per_meter', 'consumption_per_meter_unit', 'required_quantity', 'required_unit', 'notes', 'created_at', 'updated_at'],
  laminado_specifications: ['code', 'output_pti_code', 'configuration_status', 'is_catalog_master', 'name', 'description', 'lamination_type',
    'target_width_cm', 'coating_grammage_g_per_m2', 'output_product_name', 'expected_output_quantity', 'expected_output_unit',
    'standard_output_meters', 'standard_waste_percentage', 'cost_transformation_index', 'loom_roll_requirements', 'is_active', 'created_at', 'updated_at'],
  laminado_specification_materials: ['laminado_spec_id', 'material_id', 'quantity', 'unit', 'notes', 'created_at', 'updated_at'],
});
const HASH = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

const UNSEEDED_CATALOG_DESIGN = Object.freeze({
  production_boms: 'No additional BOM rows beyond the one fixed ROLLO_TELA TEST_ONLY fixture are permitted.',
  laminado_specifications: 'No additional Laminado specifications beyond the one fixed active TEST_ONLY multi-output fixture are permitted.',
  globo_specifications: 'Excluded from this extension; the delegated run coverage is Laminado-only.',
  process_formulas: 'The inspected official extrusion mix path reads Formula and FormulaIngredient; separate process-formula rows are not required for this fixture.',
});

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashJson(value) {
  return HASH(Buffer.from(JSON.stringify(value), 'utf8'));
}

function extensionPayloadSha256(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return hashJson(payload);
}

function sealExtension(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return {
    ...payload,
    artifactSeal: { algorithm: 'sha256', payloadSha256: extensionPayloadSha256(payload) },
  };
}

function verifyExtensionSeal(document) {
  return document?.artifactSeal?.algorithm === 'sha256' &&
    document.artifactSeal.payloadSha256 === extensionPayloadSha256(document);
}

function normalizeExecutionKey(value) {
  const key = String(value || '').trim().toUpperCase();
  if (!UUID_PATTERN.test(key)) fail('EXECUTION_KEY_INVALID', 'A fresh UUID execution key is required for this TEST_ONLY extension.');
  return key;
}

function buildFixtureCatalog(executionKey) {
  const key = normalizeExecutionKey(executionKey);
  const token = key.replace(/-/g, '').slice(0, 12);
  const namespace = `${EXTENSION_NAMESPACE_PREFIX}-${key}`;
  const familyCode = `TEST_ONLY_CERT_EXT_FAM_${token}`;
  const materialCode = `TEST_ONLY_CERT_EXT_MAT_${token}`;
  const internalCode = `TEST-ONLY-CERT-${token}-001`;
  const formulaCode = `F-EXT-CUSTOM-TESTONLY-${token}`;
  const extrusionPtiCode = `TEST_ONLY_CERT_EXT_EXTRUSION_PTI_V1_${token}`;
  const laminadoPtiCode = `TEST_ONLY_CERT_EXT_LAMINADO_PTI_V1_${token}`;
  const bomCode = `TEST_ONLY_CERT_EXT_BOM_V1_${token}`;
  const laminadoSpecCode = `TEST_ONLY_CERT_EXT_LAMINADO_V1_${token}`;
  const materialName = `TEST_ONLY certification material ${token}`;
  const formulaName = `TEST_ONLY certification mix ${token}`;
  const extrusionPtiName = `TEST_ONLY certification extrusion input ${token}`;
  const laminadoPtiName = `TEST_ONLY certification Laminado output ${token}`;
  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    namespace,
    executionKey: key,
    fixtureClass: 'TEST_ONLY',
    records: Object.freeze({
      family: Object.freeze({ code: familyCode, name: `TEST_ONLY certification family ${token}`, is_active: true }),
      materialCode: Object.freeze({ code: materialCode, name: materialName, is_active: true }),
      material: Object.freeze({
        internal_code: internalCode,
        internal_consecutive: '001',
        name: materialName,
        description: `${namespace}; synthetic raw material for isolated QA only; no customer catalog source.`,
        traceability_level: 'LOT',
        status: 'ACTIVE',
        is_active: true,
        unit_code: REQUIRED_REFERENCE_UNIT.code,
      }),
      formula: Object.freeze({
        code: formulaCode,
        name: formulaName,
        description: `${namespace}; single-ingredient synthetic test recipe; not a customer or production specification.`,
        batch_size_kg: SYNTHETIC_MIX_KG,
        expected_yield_pieces: SYNTHETIC_MIX_KG,
        expected_yield_kg: SYNTHETIC_MIX_KG,
        cost_index: 1,
        // FormulaMachinePolicy FIXED mode stores the database extruder ID.
        // This sentinel is replaced with the guarded live reference at insert.
        allowed_extruders: Object.freeze(['$EXTRUDER_ID']),
        restricted_extruders: Object.freeze([]),
        extruder_assignment_mode: 'FIXED',
        is_active: true,
      }),
      formulaIngredient: Object.freeze({ quantity: SYNTHETIC_MIX_KG, percentage: 100, unit: REQUIRED_REFERENCE_UNIT.code }),
      pti: Object.freeze({
        extrusion: Object.freeze({
          code: extrusionPtiCode,
          name: extrusionPtiName,
          specifications: `${namespace}; synthetic extrusion input for catalog fixtures only.`,
          color: 'TEST_ONLY',
          formula_code: formulaCode,
          extrusion_machine_number: EXTRUDER_MACHINE_NUMBER,
          telares_subarea_code: 'TELARES_ROLLO',
          unit_weight_kg: SYNTHETIC_EXTRUSION_PTI_GROSS_WEIGHT_KG,
          empty_spool_weight_kg: SYNTHETIC_EXTRUSION_PTI_TARE_KG,
          unit_weight_includes_spool_tare: true,
          unit_price: 0,
          is_active: true,
        }),
        laminado: Object.freeze({
          code: laminadoPtiCode,
          name: laminadoPtiName,
          specifications: `${namespace}; synthetic Laminado output label; no physical weight standard asserted.`,
          color: 'TEST_ONLY',
          unit_weight_kg: null,
          empty_spool_weight_kg: null,
          unit_weight_includes_spool_tare: null,
          unit_price: 0,
          is_active: true,
        }),
      }),
      bom: Object.freeze({
        code: bomCode,
        name: `TEST_ONLY certification roll ${token}`,
        description: `${namespace}; synthetic ROLLO_TELA BOM. Measurements and routes are fixture-only.`,
        product_kind: 'ROLLO_TELA',
        fabric_type: 'TUBULAR',
        target_width_cm: SYNTHETIC_ROLL_WIDTH_CM,
        target_weight_g_per_m: SYNTHETIC_ROLL_WEIGHT_G_PER_M,
        warp_density: 10,
        weft_density: 10,
        output_product_name: `TEST_ONLY certification roll ${token}`,
        expected_output_quantity: 1,
        expected_output_unit: 'ROLLO',
        standard_output_meters: SYNTHETIC_OUTPUT_METERS,
        default_route: Object.freeze(['TELARES', 'LAMINADO', 'CORTE']),
        allowed_routes: Object.freeze([Object.freeze(['TELARES', 'LAMINADO', 'CORTE'])]),
        is_provisional: false,
        is_active: true,
      }),
      bomItem: Object.freeze({ role: 'AMBOS', ratio_percentage: 100, consumption_g_per_m: SYNTHETIC_CONSUMPTION_G_PER_M,
        consumption_per_meter: null, consumption_per_meter_unit: 'KG', required_quantity: null, required_unit: 'KG' }),
      laminadoSpecification: Object.freeze({
        code: laminadoSpecCode,
        name: `TEST_ONLY certification Laminado ${token}`,
        description: `${namespace}; synthetic measurements, route, multi-output limit and recipe; not a production specification.`,
        output_pti_code: laminadoPtiCode,
        configuration_status: 'ACTIVA',
        is_catalog_master: false,
        lamination_type: 'EXTRUSION_COATING',
        target_width_cm: SYNTHETIC_ROLL_WIDTH_CM,
        coating_grammage_g_per_m2: 20,
        output_product_name: laminadoPtiName,
        expected_output_quantity: 2,
        expected_output_unit: 'ROLLO',
        standard_output_meters: SYNTHETIC_OUTPUT_METERS,
        standard_waste_percentage: 0,
        cost_transformation_index: 1,
        loom_roll_requirements: Object.freeze({ allowed_bom_ids: Object.freeze(['$bomId']),
          accepted_input_stages: Object.freeze(['TELARES']), max_outputs_per_input: SYNTHETIC_MAX_OUTPUTS_PER_INPUT }),
        is_active: true,
      }),
      laminadoSpecificationMaterial: Object.freeze({ quantity: SYNTHETIC_SPEC_RECIPE_KG, unit: REQUIRED_REFERENCE_UNIT.code,
        notes: `${namespace}; TEST_ONLY recipe quantity per fixture output.` }),
      extruderFormula: Object.freeze({ machine_number: EXTRUDER_MACHINE_NUMBER, formula_code: formulaCode, is_allowed: true }),
    }),
    referenceRequirements: Object.freeze({
      materialUnit: REQUIRED_REFERENCE_UNIT,
      activeExtruderMachineNumber: EXTRUDER_MACHINE_NUMBER,
      activeExtruderCode: 'EXT-02',
      activeTelaresRollSubareaNomenclature: 'TR',
      ptiWeightMustBeNullable: true,
      unitIsReferencedButNotInserted: true,
    }),
    insertTables: INSERT_TABLE_ALLOWLIST,
    expectedDelta: EXPECTED_DELTA,
    unseededCatalogDesign: UNSEEDED_CATALOG_DESIGN,
  });
}

function assertFixtureCatalog(catalog) {
  if (!catalog || catalog.contractVersion !== CONTRACT_VERSION || catalog.fixtureClass !== 'TEST_ONLY' ||
      catalog.namespace !== `${EXTENSION_NAMESPACE_PREFIX}-${catalog.executionKey}` ||
      !UUID_PATTERN.test(String(catalog.executionKey || ''))) {
    fail('FIXTURE_CATALOG_INVALID', 'Fixture catalog does not match the versioned TEST_ONLY extension namespace.');
  }
  const expected = buildFixtureCatalog(catalog.executionKey);
  if (canonicalJson(catalog.records) !== canonicalJson(expected.records) ||
      canonicalJson(catalog.referenceRequirements) !== canonicalJson(expected.referenceRequirements) ||
      canonicalJson(catalog.expectedDelta) !== canonicalJson(EXPECTED_DELTA) ||
      canonicalJson(catalog.insertTables) !== canonicalJson(INSERT_TABLE_ALLOWLIST)) {
    fail('FIXTURE_CATALOG_INVALID', 'Fixture rows or insert allowlist differ from the fixed versioned contract.');
  }
  return expected;
}

function resolveFixtureReferences(catalog, { extruderId, bomId }) {
  assertFixtureCatalog(catalog);
  for (const [name, id] of [['extruderId', extruderId], ['bomId', bomId]]) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) fail('FIXTURE_REFERENCE_INVALID', `A positive existing ${name} is required.`);
  }
  return Object.freeze({
    formula: Object.freeze({ ...catalog.records.formula, allowed_extruders: Object.freeze([Number(extruderId)]) }),
    laminadoSpecification: Object.freeze({
      ...catalog.records.laminadoSpecification,
      loom_roll_requirements: Object.freeze({
        allowed_bom_ids: Object.freeze([Number(bomId)]),
        accepted_input_stages: Object.freeze(['TELARES']),
        max_outputs_per_input: SYNTHETIC_MAX_OUTPUTS_PER_INPUT,
      }),
    }),
  });
}

function getExtensionArtifactPath(directory) {
  if (!directory) fail('PROTECTED_DIRECTORY_UNAVAILABLE', 'A protected directory is required for the write-once extension seal.');
  return path.join(directory, EXTENSION_FILE_NAME);
}

function assertProtectedDirectory(directory) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch { fail('PROTECTED_DIRECTORY_UNAVAILABLE', 'The protected QA industrial artifact directory is unavailable.'); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('PROTECTED_DIRECTORY_INVALID', 'Protected QA artifact path must be a direct, non-symlink directory.');
  const expected = path.resolve(getProtectedArtifactDirectory());
  if (path.resolve(directory).toLowerCase() !== expected.toLowerCase()) {
    fail('PROTECTED_DIRECTORY_INVALID', 'Industrial QA seals may be written only to the protected LOCALAPPDATA\TraceFlow\qa-industrial directory.');
  }
  const workspaceRoot = path.resolve(__dirname, '../../../..').toLowerCase();
  const resolved = path.resolve(directory).toLowerCase();
  if (resolved === workspaceRoot || resolved.startsWith(`${workspaceRoot}${path.sep.toLowerCase()}`) ||
      resolved.split(path.sep).some((part) => part.toLowerCase() === 'onedrive')) {
    fail('PROTECTED_DIRECTORY_INVALID', 'Protected industrial QA evidence must remain outside Git and OneDrive.');
  }
}

function readRegularProtectedFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch { fail('PROTECTED_ARTIFACT_MISSING', `Required protected artifact is missing: ${path.basename(file)}.`); }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('PROTECTED_ARTIFACT_INVALID', 'Protected QA evidence must be a regular, non-symlink file.');
  const bytes = fs.readFileSync(file);
  return { bytes, sha256: HASH(bytes), document: JSON.parse(bytes.toString('utf8')) };
}

function quoteIdentifier(identifier) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(identifier))) fail('IDENTIFIER_INVALID', 'Unsafe fixed database identifier in baseline extension.');
  return `"${identifier}"`;
}

function tableContractMap(contracts = MASTER_DATA_TABLES) {
  return new Map(contracts.map((entry) => [entry.table, entry]));
}

function selectedColumns(contract, { historical = false, historicalBaseline = null } = {}) {
  if (historical) {
    const row = historicalBaseline?.tables?.find((entry) => entry.table === contract.table);
    const columns = row?.protectedColumns || row?.immutableCols;
    if (!Array.isArray(columns) || !columns.length) fail('HISTORICAL_CONTRACT_INVALID', `Historical row contract is missing for ${contract.table}.`);
    return columns;
  }
  return contract.immutableCols || contract.protectedColumns;
}

function hashProjection(row, columns) {
  const canonical = {};
  for (const column of columns) {
    const value = row[column];
    canonical[column] = value instanceof Date ? value.toISOString() : value;
  }
  return HASH(Buffer.from(JSON.stringify(canonical), 'utf8'));
}

async function readRowHashSnapshots(client, contracts, { historical = false, historicalBaseline = null } = {}) {
  const result = new Map();
  const allTables = tableContractMap(contracts);
  for (const [table, contract] of allTables) {
    const columns = selectedColumns(contract, { historical, historicalBaseline });
    const physicalResult = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
      [table]
    );
    assertRequiredFingerprintColumns({ ...contract, immutableCols: columns }, new Set(physicalResult.rows.map((row) => row.column_name)));
    const selectedSql = columns.map(quoteIdentifier).join(', ');
    const orderColumns = contract.orderBy.split(',').map((column) => column.trim());
    const orderSql = orderColumns.map((column) => `${quoteIdentifier(column)} ASC`).join(', ');
    const rows = await client.query(`SELECT ${selectedSql} FROM public.${quoteIdentifier(table)} ORDER BY ${orderSql}`);
    result.set(table, rows.rows.map((row) => hashProjection(row, columns)));
  }
  return result;
}

function multisetCounts(values) {
  const counts = new Map();
  for (const value of values || []) counts.set(value, (counts.get(value) || 0) + 1);
  return counts;
}

function subtractMultiset(after, before, label = 'row set') {
  const counts = multisetCounts(after);
  for (const item of before || []) {
    const remaining = counts.get(item) || 0;
    if (remaining <= 0) fail('BASELINE_ROW_REMOVED', `Existing ${label} row hash is missing after extension.`);
    if (remaining === 1) counts.delete(item);
    else counts.set(item, remaining - 1);
  }
  return [...counts.entries()].flatMap(([value, count]) => Array(count).fill(value)).sort();
}

function assertInsertOnlySnapshot({ beforeRows, afterRows, insertedRowHashes, expectedDelta, table, label }) {
  const actualInserted = subtractMultiset(afterRows, beforeRows, `${label}.${table}`);
  const expected = [...(insertedRowHashes || [])].sort();
  if (actualInserted.length !== expectedDelta || expected.length !== expectedDelta ||
      canonicalJson(actualInserted) !== canonicalJson(expected)) {
    fail('INSERT_DELTA_MISMATCH', `${label} insert-only row hash delta differs from the exact allowlisted inserts at ${table}.`);
  }
  return { insertedRows: actualInserted.length, beforeRowHashes: [...beforeRows], afterRowHashes: [...afterRows], insertedRowHashes: actualInserted };
}

function assertExactDeltaCounts(delta, expected = EXPECTED_DELTA) {
  const keys = Object.keys(delta || {}).filter((table) => delta[table] !== 0).sort();
  const expectedKeys = Object.keys(expected).filter((table) => expected[table] !== 0).sort();
  if (canonicalJson(keys) !== canonicalJson(expectedKeys) ||
      expectedKeys.some((table) => delta[table] !== expected[table]) ||
      Object.keys(delta || {}).some((table) => !INSERT_TABLE_ALLOWLIST.includes(table))) {
    fail('INSERT_TABLE_ALLOWLIST_MISMATCH', 'Inserted table counts exceed or differ from the exact versioned allowlist.');
  }
  return true;
}

function assertFingerprintMatches(actual, expected, label) {
  const differences = admin.compareFingerprint(actual, expected);
  if (differences.length) fail('FINGERPRINT_MISMATCH', `${label} does not match its sealed reference: ${differences.join('; ')}.`);
  return true;
}

function assertHistoricalRowsMatchPriorSeal(rowHashes, priorTables, label) {
  for (const prior of priorTables || []) {
    const actual = rowHashes.get(prior.table);
    if (!Array.isArray(actual) || !Array.isArray(prior.rowHashes) ||
        canonicalJson(actual) !== canonicalJson(prior.rowHashes) || actual.length !== prior.rowCount) {
      fail('HISTORICAL_ROW_SNAPSHOT_MISMATCH', `${label} differs from the previous sealed historical row snapshot at ${prior.table}.`);
    }
  }
  return true;
}

function assertGuardCount(count, stage) {
  if (Number(count) !== 60) fail('GUARD_COUNT_MISMATCH', `QA industrial guard count must be exactly 60 ${stage}.`);
  return 60;
}

async function readGuardCount(client) {
  const result = await client.query(`
    SELECT COUNT(*)::INTEGER AS count
      FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname LIKE 'trg_qa_no_%'
  `);
  return Number(result.rows[0]?.count);
}

function getProtectedArtifactDirectory(localAppData = process.env.LOCALAPPDATA) {
  if (!localAppData) fail('PROTECTED_DIRECTORY_UNAVAILABLE', 'LOCALAPPDATA is required for the protected industrial QA artifacts.');
  return path.join(localAppData, 'TraceFlow', 'qa-industrial');
}

function validateBaselineDocuments({ directory, protectedEnv, baseline, baselineFileSha256, candidateArtifact, candidateArtifactFileSha256, initializationReport, initializationReportFileSha256, priorOperatingSeal, priorOperatingSealFileSha256 }) {
  if (!transition.verifyCandidateArtifactSeal(candidateArtifact)) fail('CANDIDATE_SEAL_INVALID', 'Protected v3 candidate fingerprint seal is invalid.');
  operating.assertOperatingBaselineContract(priorOperatingSeal);
  operating.assertInitializationReport({
    report: initializationReport,
    reportFileSha256: initializationReportFileSha256,
    baseline,
    baselineFileSha256,
    candidateReport: candidateArtifact,
    candidateArtifactFileSha256,
    expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    protectedDirectory: directory,
  });
  if (!SHA256_PATTERN.test(String(priorOperatingSealFileSha256 || '')) ||
      priorOperatingSeal.target?.database !== admin.TARGET.database ||
      priorOperatingSeal.target?.host !== admin.TARGET.host || Number(priorOperatingSeal.target?.port) !== admin.TARGET.port ||
      priorOperatingSeal.target?.marker !== admin.TARGET.marker || priorOperatingSeal.target?.migrator !== admin.TARGET.migrator ||
      priorOperatingSeal.target?.instanceId !== protectedEnv.DB_TEST_INSTANCE_ID) {
    fail('PRIOR_OPERATING_SEAL_TARGET_MISMATCH', 'Existing operating seal is not bound to the exact protected QA industrial instance.');
  }
  const priorEvidence = priorOperatingSeal.transitionEvidence;
  if (priorEvidence?.historicalBaselineV2?.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      priorEvidence?.historicalBaselineV2?.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      priorEvidence?.historicalAfterV2?.tables?.length !== MASTER_DATA_TABLES.length ||
      priorOperatingSeal.operatingFingerprint?.fingerprintVersion !== 3 ||
      priorOperatingSeal.operatingFingerprint?.tables?.length !== MASTER_DATA_TABLES.length) {
    fail('PRIOR_OPERATING_SEAL_CONTRACT_MISMATCH', 'Existing operating seal lacks the complete certified v2/v3 baseline lineage.');
  }
  return true;
}

function assertExtensionSealContract(document, { validatePriorSeal } = {}) {
  if (document?.format !== EXTENSION_FORMAT || document.contractVersion !== CONTRACT_VERSION ||
      document.status !== 'SEALED' || !verifyExtensionSeal(document)) {
    fail('EXTENSION_SEAL_INVALID', 'Baseline extension format, version, status, or write-once seal is invalid.');
  }
  const target = document.target;
  if (target?.database !== admin.TARGET.database || target?.host !== admin.TARGET.host ||
      Number(target?.port) !== admin.TARGET.port || target?.migrator !== admin.TARGET.migrator ||
      target?.marker !== admin.TARGET.marker || !UUID_PATTERN.test(String(target?.instanceId || ''))) {
    fail('EXTENSION_TARGET_MISMATCH', 'Baseline extension is not bound to the exact industrial QA target.');
  }
  const previous = document.priorOperatingSeal;
  if (!previous || previous.fileName !== operating.OPERATING_BASELINE_FILE_NAME ||
      !SHA256_PATTERN.test(String(previous.fileSha256 || '')) || !SHA256_PATTERN.test(String(previous.embeddedBytesSha256 || '')) ||
      !previous.document || !operating.verifyOperatingBaselineSeal(previous.document)) {
    fail('PRIOR_OPERATING_SEAL_INVALID', 'Full previous operating seal and its exact file digest are required.');
  }
  const rawBytes = Buffer.from(String(previous.rawFileBase64 || ''), 'base64');
  if (!rawBytes.length || HASH(rawBytes) !== previous.fileSha256 || HASH(rawBytes) !== previous.embeddedBytesSha256 ||
      canonicalJson(JSON.parse(rawBytes.toString('utf8'))) !== canonicalJson(previous.document)) {
    fail('PRIOR_OPERATING_SEAL_BYTES_MISMATCH', 'Embedded previous operating seal bytes do not match the preserved seal document.');
  }
  if (validatePriorSeal === true) operating.assertOperatingBaselineContract(previous.document);
  if (previous.document.target?.database !== target.database || previous.document.target?.host !== target.host ||
      Number(previous.document.target?.port) !== Number(target.port) || previous.document.target?.marker !== target.marker ||
      previous.document.target?.migrator !== target.migrator || previous.document.target?.instanceId !== target.instanceId) {
    fail('PRIOR_OPERATING_SEAL_TARGET_MISMATCH', 'The preserved operating seal is not bound to the extension target and instance.');
  }
  const extension = document.extensionEvidence;
  if (!extension || extension.transaction?.isolation !== 'SERIALIZABLE' || extension.transaction?.committed !== true ||
      extension.transaction?.insertOnly !== true || extension.transaction?.usedDelete !== false ||
      extension.transaction?.usedUpdate !== false || extension.transaction?.usedTruncate !== false ||
      assertGuardCount(extension.guards?.before, 'before') !== 60 || assertGuardCount(extension.guards?.after, 'after') !== 60) {
    fail('EXTENSION_EVIDENCE_INVALID', 'Extension must prove one serializable insert-only commit with 60 guards before and after.');
  }
  const catalog = extension.fixtureCatalog;
  assertFixtureCatalog(catalog);
  assertExactDeltaCounts(extension.tableDeltas, EXPECTED_DELTA);
  assertFixtureMaterialization(extension.catalogScope, catalog);
  const priorHistorical = previous.document.transitionEvidence?.historicalBaselineV2;
  const priorHistoricalAfter = previous.document.transitionEvidence?.historicalAfterV2;
  const priorOperational = previous.document.operatingFingerprint;
  if (!priorHistorical || priorHistorical.fingerprintVersion !== 2 ||
      priorHistorical.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      priorHistorical.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      priorHistorical.tables?.length !== MASTER_DATA_TABLES.length ||
      priorHistoricalAfter?.tables?.length !== MASTER_DATA_TABLES.length ||
      priorOperational?.fingerprintVersion !== 3 || priorOperational.tables?.length !== MASTER_DATA_TABLES.length) {
    fail('PRIOR_BASELINE_LINEAGE_INVALID', 'Embedded prior seal does not contain the complete historical-v2 and operational-v3 baseline lineage.');
  }
  if (extension.priorHistoricalBaseline?.fingerprintVersion !== priorHistorical.fingerprintVersion ||
      extension.priorHistoricalBaseline?.totalMasterRows !== priorHistorical.totalMasterRows ||
      extension.priorHistoricalBaseline?.globalMasterDataSha256 !== priorHistorical.globalMasterDataSha256 ||
      canonicalJson(extension.priorHistoricalBaseline?.rowHashes) !== canonicalJson(priorHistorical.tables.map((table) => ({
        table: table.table, rowCount: table.rowCount, rowHashes: table.rowHashes,
      })))) {
    fail('HISTORICAL_BASELINE_NOT_PRESERVED', 'The complete original historical baseline must remain byte-for-byte represented in the extension evidence.');
  }
  assertFingerprintMatches(extension.historicalV2?.before, priorHistoricalAfter, 'Historical-v2 before snapshot');
  assertFingerprintMatches(extension.operationalV3?.before, priorOperational, 'Operational-v3 before snapshot');
  const finalFingerprint = document.finalOperatingFingerprint;
  assertFingerprintMatches(extension.operationalV3?.after, finalFingerprint, 'Operational-v3 after snapshot');
  for (const [label, snapshot] of [
    ['historical-v2 before', extension.historicalV2?.before],
    ['historical-v2 after', extension.historicalV2?.after],
    ['operational-v3 before', extension.operationalV3?.before],
    ['operational-v3 after', extension.operationalV3?.after],
  ]) {
    assertRowSnapshot(snapshot, MASTER_DATA_TABLES, label);
  }
  if (canonicalJson(extension.rowTransitions?.tables?.map((row) => row.table)) !==
      canonicalJson(MASTER_DATA_TABLES.map((table) => table.table))) {
    fail('EXTENSION_ROW_TRANSITION_INVALID', 'Every protected master table must have a row-by-row transition record.');
  }
  for (const contract of MASTER_DATA_TABLES) {
    const table = contract.table;
    const transitionRow = extension.rowTransitions.tables.find((entry) => entry.table === table);
    const expectedDelta = EXPECTED_DELTA[table] || 0;
    const inserted = extension.insertedRows?.[table];
    const historicalBeforeTable = extension.historicalV2.before.tables.find((entry) => entry.table === table);
    const historicalAfterTable = extension.historicalV2.after.tables.find((entry) => entry.table === table);
    const operationalBeforeTable = extension.operationalV3.before.tables.find((entry) => entry.table === table);
    const operationalAfterTable = extension.operationalV3.after.tables.find((entry) => entry.table === table);
    const priorHistoricalAfterTable = priorHistoricalAfter.tables.find((entry) => entry.table === table);
    if (!transitionRow || !inserted || inserted.insertedCount !== expectedDelta ||
        !Array.isArray(transitionRow.historicalV2BeforeRowHashes) ||
        !Array.isArray(transitionRow.historicalV2AfterRowHashes) ||
        !Array.isArray(transitionRow.operationalV3BeforeRowHashes) ||
        !Array.isArray(transitionRow.operationalV3AfterRowHashes) ||
        !Array.isArray(transitionRow.historicalV2InsertedRowHashes) ||
        !Array.isArray(transitionRow.operationalV3InsertedRowHashes)) {
      fail('EXTENSION_ROW_TRANSITION_INVALID', `Per-row before/after evidence is incomplete at ${table}.`);
    }
    if (!historicalBeforeTable || !historicalAfterTable || !operationalBeforeTable || !operationalAfterTable ||
        !priorHistoricalAfterTable ||
        historicalBeforeTable.rowCount !== transitionRow.historicalV2BeforeRowHashes.length ||
        historicalAfterTable.rowCount !== transitionRow.historicalV2AfterRowHashes.length ||
        operationalBeforeTable.rowCount !== transitionRow.operationalV3BeforeRowHashes.length ||
        operationalAfterTable.rowCount !== transitionRow.operationalV3AfterRowHashes.length ||
        canonicalJson(historicalBeforeTable.rowHashes) !== canonicalJson(transitionRow.historicalV2BeforeRowHashes) ||
        canonicalJson(historicalAfterTable.rowHashes) !== canonicalJson(transitionRow.historicalV2AfterRowHashes) ||
        canonicalJson(operationalBeforeTable.rowHashes) !== canonicalJson(transitionRow.operationalV3BeforeRowHashes) ||
        canonicalJson(operationalAfterTable.rowHashes) !== canonicalJson(transitionRow.operationalV3AfterRowHashes) ||
        canonicalJson(priorHistoricalAfterTable.rowHashes) !== canonicalJson(transitionRow.historicalV2BeforeRowHashes) ||
        Number(priorHistoricalAfterTable.rowCount) !== transitionRow.historicalV2BeforeRowHashes.length ||
        historicalAfterTable.rowCount !== historicalBeforeTable.rowCount + expectedDelta ||
        operationalAfterTable.rowCount !== operationalBeforeTable.rowCount + expectedDelta ||
        (expectedDelta === 0 && (historicalAfterTable.sha256 !== historicalBeforeTable.sha256 ||
          operationalAfterTable.sha256 !== operationalBeforeTable.sha256))) {
      fail('EXTENSION_ROW_TRANSITION_INVALID', `Table fingerprint/count does not match its row-level transition at ${table}.`);
    }
    const originalRows = extension.priorHistoricalBaseline.rowHashes.find((entry) => entry.table === table);
    if (!originalRows || originalRows.rowCount !== originalRows.rowHashes?.length) {
      fail('HISTORICAL_BASELINE_NOT_PRESERVED', `Original baseline row hashes are incomplete at ${table}.`);
    }
    subtractMultiset(transitionRow.historicalV2BeforeRowHashes, originalRows.rowHashes, `original historical baseline.${table}`);
    assertHashList(transitionRow.historicalV2BeforeRowHashes, `historical-v2 before ${table}`);
    assertHashList(transitionRow.historicalV2AfterRowHashes, `historical-v2 after ${table}`);
    assertHashList(transitionRow.operationalV3BeforeRowHashes, `operational-v3 before ${table}`);
    assertHashList(transitionRow.operationalV3AfterRowHashes, `operational-v3 after ${table}`);
    assertInsertOnlySnapshot({ beforeRows: transitionRow.historicalV2BeforeRowHashes,
      afterRows: transitionRow.historicalV2AfterRowHashes, insertedRowHashes: inserted.historicalV2RowHashes,
      expectedDelta, table, label: 'historical-v2' });
    assertInsertOnlySnapshot({ beforeRows: transitionRow.operationalV3BeforeRowHashes,
      afterRows: transitionRow.operationalV3AfterRowHashes, insertedRowHashes: inserted.operationalV3RowHashes,
      expectedDelta, table, label: 'operational-v3' });
    if (canonicalJson(transitionRow.historicalV2InsertedRowHashes) !== canonicalJson(inserted.historicalV2RowHashes) ||
        canonicalJson(transitionRow.operationalV3InsertedRowHashes) !== canonicalJson(inserted.operationalV3RowHashes)) {
      fail('EXTENSION_ROW_TRANSITION_INVALID', `Recorded inserted row hashes differ from the table transition at ${table}.`);
    }
  }
  const expectedFinalRows = Number(previous.document.operatingFingerprint.totalMasterRows) +
    Object.values(EXPECTED_DELTA).reduce((sum, count) => sum + count, 0);
  if (finalFingerprint?.fingerprintVersion !== 3 || finalFingerprint?.totalMasterRows !== expectedFinalRows ||
      finalFingerprint?.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      !SHA256_PATTERN.test(String(finalFingerprint.globalMasterDataSha256 || '')) ||
      finalFingerprint?.globalMasterDataSha256 !== extension.operationalV3.after.globalMasterDataSha256 ||
      canonicalJson(finalFingerprint) !== canonicalJson(extension.operationalV3.after) ||
      extension.historicalV2.after.totalMasterRows !== extension.historicalV2.before.totalMasterRows +
        Object.values(EXPECTED_DELTA).reduce((sum, count) => sum + count, 0)) {
    fail('EXTENSION_FINAL_FINGERPRINT_INVALID', 'Final fingerprint must equal the prior sealed fingerprint plus the exact insert-only delta.');
  }
  return true;
}

function assertHashList(values, label) {
  if (!Array.isArray(values) || values.some((value) => !SHA256_PATTERN.test(String(value)))) {
    fail('EXTENSION_ROW_SNAPSHOT_INVALID', `Invalid SHA-256 row hash in ${label}.`);
  }
  return true;
}

function assertFixtureMaterialization(scope, catalog) {
  const refs = scope?.resolvedReferenceIds;
  const ids = scope?.insertedRecordIds;
  const idNames = ['familyId', 'materialCodeId', 'materialId', 'formulaId', 'ingredientId', 'extrusionPtiId',
    'laminatedPtiId', 'extruderFormulaId', 'bomId', 'bomItemId', 'laminadoSpecificationId', 'laminadoRecipeId'];
  const measurements = scope?.fixtureMeasurements;
  const weights = scope?.fixturePtiWeightProfiles;
  if (scope?.insertedTables?.length !== INSERT_TABLE_ALLOWLIST.length ||
      canonicalJson(scope.insertedTables) !== canonicalJson(INSERT_TABLE_ALLOWLIST) ||
      scope.noClientMaterialReferences !== true ||
      Number(refs?.unitId) <= 0 || Number(refs?.extruderId) <= 0 || Number(refs?.subareaId) <= 0 ||
      scope.unitReference?.code !== REQUIRED_REFERENCE_UNIT.code || scope.unitReference?.id !== Number(refs.unitId) ||
      scope.unitReference?.inserted !== false ||
      idNames.some((name) => !Number.isSafeInteger(Number(ids?.[name])) || Number(ids[name]) <= 0) ||
      Number(refs.extruderId) !== Number(ids?.formulaAllowedExtruderId) ||
      refs.extruderMachineNumber !== EXTRUDER_MACHINE_NUMBER || refs.subareaNomenclature !== 'TR' ||
      catalog.records.pti.extrusion.telares_subarea_code !== 'TELARES_ROLLO' ||
      !/^F-EXT-CUSTOM-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(catalog.records.formula.code) ||
      Number(ids?.ptiInBomId) !== Number(ids?.extrusionPtiId) || Number(ids?.ptiCount) !== 2 ||
      Number(ids?.recipeMaterialId) !== Number(ids?.materialId) ||
      Number(ids?.laminatedOutputPtiId) !== Number(ids?.laminatedPtiId) ||
      Number(ids?.allowedBomIds?.[0]) !== Number(ids?.bomId) || ids?.allowedBomIds?.length !== 1 ||
      measurements?.coatingAreaM2 !== SYNTHETIC_ROLL_WIDTH_CM / 100 * SYNTHETIC_OUTPUT_METERS ||
      measurements?.coatingMaterialKg !== SYNTHETIC_SPEC_RECIPE_KG ||
      measurements?.coatingGrammageGPerM2 !== 20 || measurements?.expectedOutputKg !== 7.5 ||
      measurements?.inputRollKg !== 6.5 || measurements?.outputCount !== SYNTHETIC_MAX_OUTPUTS_PER_INPUT ||
      measurements?.eachOutputMeters !== SYNTHETIC_OUTPUT_METERS / SYNTHETIC_MAX_OUTPUTS_PER_INPUT ||
      measurements?.eachOutputKg !== 3.75 || measurements?.fixtureOnly !== true ||
      measurements?.physicalMeasurementEvidence !== false ||
      weights?.extrusionInput?.unit_weight_kg !== SYNTHETIC_EXTRUSION_PTI_GROSS_WEIGHT_KG ||
      weights?.extrusionInput?.empty_spool_weight_kg !== SYNTHETIC_EXTRUSION_PTI_TARE_KG ||
      weights?.extrusionInput?.unit_weight_includes_spool_tare !== true || weights?.extrusionInput?.fixtureOnly !== true ||
      weights?.extrusionInput?.physicalWeighingEvidence !== false ||
      weights?.laminatedOutput?.unit_weight_kg !== null || weights?.laminatedOutput?.empty_spool_weight_kg !== null ||
      weights?.laminatedOutput?.unit_weight_includes_spool_tare !== null) {
    fail('FIXTURE_MATERIALIZATION_INVALID', 'Materialized fixture references or explicit TEST_ONLY mass/route contract are incomplete.');
  }
  if (catalog.records.laminadoSpecification.loom_roll_requirements.max_outputs_per_input !== measurements.outputCount) {
    fail('FIXTURE_MATERIALIZATION_INVALID', 'Laminado multi-output fixture does not match its sealed measurement contract.');
  }
  return true;
}

function assertRowSnapshot(snapshot, contracts, label) {
  if (!snapshot || snapshot.tables?.length !== contracts.length) {
    fail('EXTENSION_ROW_SNAPSHOT_INVALID', `${label} must cover all protected master tables.`);
  }
  for (const contract of contracts) {
    const table = snapshot.tables.find((entry) => entry.table === contract.table);
    if (!table || !Number.isSafeInteger(table.rowCount) || table.rowCount < 0 ||
        !SHA256_PATTERN.test(String(table.sha256 || '')) || table.rowHashes?.length !== table.rowCount) {
      fail('EXTENSION_ROW_SNAPSHOT_INVALID', `${label} has an invalid row count or fingerprint for ${contract.table}.`);
    }
    assertHashList(table.rowHashes, `${label}.${contract.table}`);
  }
  const rowCountSum = snapshot.tables.reduce((sum, table) => sum + table.rowCount, 0);
  if (rowCountSum !== snapshot.totalMasterRows || snapshot.masterTablesEvaluated !== contracts.length) {
    fail('EXTENSION_ROW_SNAPSHOT_INVALID', `${label} total rows or table count do not match its per-table snapshots.`);
  }
  return true;
}

function sealExtensionDocument({ protectedEnv, priorOperatingSealBytes, priorOperatingSealFileSha256, before, after, catalog, insertedRows, insertedIds, tableDeltas, guardTriggers }) {
  const priorDocument = JSON.parse(priorOperatingSealBytes.toString('utf8'));
  const rowTransitions = [];
  for (const contract of MASTER_DATA_TABLES) {
    const v2Before = before.historicalV2Rows.get(contract.table);
    const v2After = after.historicalV2Rows.get(contract.table);
    const v3Before = before.operationalV3Rows.get(contract.table);
    const v3After = after.operationalV3Rows.get(contract.table);
    const insertedV2 = insertedRows.get(contract.table)?.v2 || [];
    const insertedV3 = insertedRows.get(contract.table)?.v3 || [];
    const expectedDelta = EXPECTED_DELTA[contract.table] || 0;
    const historicalDiff = assertInsertOnlySnapshot({ beforeRows: v2Before, afterRows: v2After, insertedRowHashes: insertedV2, expectedDelta, table: contract.table, label: 'historical-v2' });
    const operationalDiff = assertInsertOnlySnapshot({ beforeRows: v3Before, afterRows: v3After, insertedRowHashes: insertedV3, expectedDelta, table: contract.table, label: 'operational-v3' });
    rowTransitions.push({ table: contract.table,
      historicalV2BeforeRowHashes: historicalDiff.beforeRowHashes,
      historicalV2AfterRowHashes: historicalDiff.afterRowHashes,
      historicalV2InsertedRowHashes: historicalDiff.insertedRowHashes,
      operationalV3BeforeRowHashes: operationalDiff.beforeRowHashes,
      operationalV3AfterRowHashes: operationalDiff.afterRowHashes,
      operationalV3InsertedRowHashes: operationalDiff.insertedRowHashes });
  }
  const beforeExpectedV3 = priorDocument.operatingFingerprint;
  assertFingerprintMatches(before.operationalV3, beforeExpectedV3, 'Pre-extension live v3 fingerprint');
  const historicalOriginal = priorDocument.transitionEvidence.historicalBaselineV2;
  assertHistoricalRowsMatchPriorSeal(before.historicalV2Rows, priorDocument.transitionEvidence.historicalAfterV2.tables, 'Pre-extension live historical-v2 snapshot');
  const priorSeal = {
    fileName: operating.OPERATING_BASELINE_FILE_NAME,
    fileSha256: priorOperatingSealFileSha256,
    embeddedBytesSha256: HASH(priorOperatingSealBytes),
    rawFileBase64: priorOperatingSealBytes.toString('base64'),
    document: priorDocument,
  };
  const fixtureCatalog = catalog;
  const extensionEvidence = {
    contractVersion: CONTRACT_VERSION,
    namespace: fixtureCatalog.namespace,
    fixtureCatalog,
    priorHistoricalBaseline: {
      fingerprintVersion: historicalOriginal.fingerprintVersion,
      totalMasterRows: historicalOriginal.totalMasterRows,
      globalMasterDataSha256: historicalOriginal.globalMasterDataSha256,
      rowHashes: historicalOriginal.tables.map((table) => ({ table: table.table, rowCount: table.rowCount, rowHashes: [...table.rowHashes] })),
    },
    historicalV2: { before: before.v2Before, after: after.v2After },
    operationalV3: { before: before.v3Before, after: after.v3After },
    rowTransitions: { tables: rowTransitions },
    tableDeltas: { ...tableDeltas },
    insertedRows: Object.fromEntries(MASTER_DATA_TABLES.map(({ table }) => {
      const value = insertedRows.get(table) || { count: 0, v2: [], v3: [] };
      return [table, { insertedCount: value.count, historicalV2RowHashes: [...value.v2], operationalV3RowHashes: [...value.v3] }];
    })),
    guards: { before: guardTriggers.before, after: guardTriggers.after, contractVerifiedBefore: true, contractVerifiedAfter: true },
    transaction: { isolation: 'SERIALIZABLE', committed: true, insertOnly: true, usedDelete: false, usedUpdate: false, usedTruncate: false,
      role: admin.TARGET.migrator, target: admin.TARGET.database },
    catalogScope: {
      insertedTables: [...INSERT_TABLE_ALLOWLIST],
      unitReference: { code: REQUIRED_REFERENCE_UNIT.code, id: before.referenceIds.unitId, inserted: false },
      resolvedReferenceIds: {
        unitId: before.referenceIds.unitId,
        extruderId: before.referenceIds.extruderId,
        extruderMachineNumber: EXTRUDER_MACHINE_NUMBER,
        subareaId: before.referenceIds.subareaId,
        subareaNomenclature: catalog.referenceRequirements.activeTelaresRollSubareaNomenclature,
      },
      insertedRecordIds: {
        ...insertedIds,
        formulaAllowedExtruderId: before.referenceIds.extruderId,
        ptiInBomId: insertedIds.extrusionPtiId,
        ptiCount: 2,
        recipeMaterialId: insertedIds.materialId,
        laminatedOutputPtiId: insertedIds.laminatedPtiId,
        allowedBomIds: [insertedIds.bomId],
      },
      fixtureMeasurements: {
        inputRollKg: 6.5,
        inputMeters: SYNTHETIC_OUTPUT_METERS,
        rollWidthCm: SYNTHETIC_ROLL_WIDTH_CM,
        rollWeightGPerM: SYNTHETIC_ROLL_WEIGHT_G_PER_M,
        coatingAreaM2: SYNTHETIC_ROLL_WIDTH_CM / 100 * SYNTHETIC_OUTPUT_METERS,
        coatingGrammageGPerM2: 20,
        coatingMaterialKg: SYNTHETIC_SPEC_RECIPE_KG,
        expectedOutputKg: 7.5,
        outputCount: SYNTHETIC_MAX_OUTPUTS_PER_INPUT,
        eachOutputMeters: SYNTHETIC_OUTPUT_METERS / SYNTHETIC_MAX_OUTPUTS_PER_INPUT,
        eachOutputKg: 3.75,
        fixtureOnly: true,
        physicalMeasurementEvidence: false,
      },
      fixturePtiWeightProfiles: {
        extrusionInput: { unit_weight_kg: SYNTHETIC_EXTRUSION_PTI_GROSS_WEIGHT_KG,
          empty_spool_weight_kg: SYNTHETIC_EXTRUSION_PTI_TARE_KG, unit_weight_includes_spool_tare: true,
          netUnitWeightKg: SYNTHETIC_EXTRUSION_PTI_GROSS_WEIGHT_KG - SYNTHETIC_EXTRUSION_PTI_TARE_KG,
          fixtureOnly: true, physicalWeighingEvidence: false },
        laminatedOutput: { unit_weight_kg: null, empty_spool_weight_kg: null, unit_weight_includes_spool_tare: null,
          physicalWeightStandardAsserted: false },
      },
      noClientMaterialReferences: true,
      unseededCatalogDesign: UNSEEDED_CATALOG_DESIGN,
    },
  };
  const document = sealExtension({
    format: EXTENSION_FORMAT,
    contractVersion: CONTRACT_VERSION,
    status: 'SEALED',
    sealedAt: new Date().toISOString(),
    target: {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      marker: admin.TARGET.marker,
      migrator: admin.TARGET.migrator,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    },
    priorOperatingSeal: priorSeal,
    fixtureNamespace: fixtureCatalog.namespace,
    extensionEvidence,
    finalOperatingFingerprint: after.v3After,
  });
  assertExtensionSealContract(document);
  return document;
}

function writeExtensionSealOnce(document, directory) {
  assertProtectedDirectory(directory);
  assertExtensionSealContract(document);
  const file = getExtensionArtifactPath(directory);
  let existing;
  try { existing = fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) fail('EXTENSION_SEAL_COLLISION', 'Baseline extension file already exists; existing seal is never replaced.');
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return { file, fileSha256: HASH(bytes), writeOnce: true };
}

function readAndVerifyExtension(directory = getProtectedArtifactDirectory()) {
  assertProtectedDirectory(directory);
  const extensionFile = readRegularProtectedFile(getExtensionArtifactPath(directory));
  assertExtensionSealContract(extensionFile.document, { validatePriorSeal: true });
  const priorFile = readRegularProtectedFile(operating.getOperatingBaselinePath(directory));
  if (priorFile.sha256 !== extensionFile.document.priorOperatingSeal.fileSha256 ||
      canonicalJson(priorFile.document) !== canonicalJson(extensionFile.document.priorOperatingSeal.document)) {
    fail('PRIOR_OPERATING_SEAL_CHANGED', 'The original operating seal file no longer matches its preserved extension reference.');
  }
  const pinned = transition.loadPinnedBaseline(directory);
  const historical = extensionFile.document.priorOperatingSeal.document.transitionEvidence.historicalBaselineV2;
  if (pinned.fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      pinned.baseline.totalMasterRows !== historical.totalMasterRows ||
      pinned.baseline.globalMasterDataSha256 !== historical.globalMasterDataSha256) {
    fail('HISTORICAL_BASELINE_FILE_MISMATCH', 'The original historical baseline file differs from the preserved extension lineage.');
  }
  return { document: extensionFile.document, file: getExtensionArtifactPath(directory), fileSha256: extensionFile.sha256 };
}

function assertLiveFingerprintMatchesExtension(liveFingerprint, artifact, { validatePriorSeal = true } = {}) {
  const document = artifact?.document || artifact;
  assertExtensionSealContract(document, { validatePriorSeal });
  assertFingerprintMatches(liveFingerprint, document.finalOperatingFingerprint, 'Live operational v3 fingerprint vs. sealed extension');
  return true;
}

async function assertExactReferenceRows(client, catalog) {
  const records = catalog.records;
  const collisionSpecs = [
    ['material_families', 'code', records.family.code],
    ['material_codes', 'code', records.materialCode.code],
    ['materials', 'internal_code', records.material.internal_code],
    ['formulas', 'code', records.formula.code],
    ['pti_products', 'code', records.pti.extrusion.code],
    ['pti_products', 'code', records.pti.laminado.code],
    ['production_boms', 'code', records.bom.code],
    ['laminado_specifications', 'code', records.laminadoSpecification.code],
    ['laminado_specifications', 'output_pti_code', records.laminadoSpecification.output_pti_code],
  ];
  for (const [table, column, value] of collisionSpecs) {
    if (!INSERT_TABLE_ALLOWLIST.includes(table)) fail('INSERT_TABLE_ALLOWLIST_MISMATCH', 'Collision check table escaped the insert allowlist.');
    const expression = column === 'output_pti_code'
      ? `UPPER(${quoteIdentifier(column)})=UPPER($1)`
      : `${quoteIdentifier(column)}=$1`;
    const result = await client.query(`SELECT id FROM public.${quoteIdentifier(table)} WHERE ${expression} ORDER BY id FOR UPDATE`, [value]);
    if (result.rowCount !== 0) fail('FIXTURE_IDENTITY_COLLISION', `TEST_ONLY namespace collision at ${table}.${column}; existing rows are never reused.`);
  }
  for (const [table, where] of [
    ['laminado_specifications', "is_active=TRUE"],
    ['laminado_specifications', "is_catalog_master=TRUE"],
  ]) {
    const result = await client.query(`SELECT id FROM public.${quoteIdentifier(table)} WHERE ${where} ORDER BY id FOR UPDATE`);
    if (result.rowCount !== 0) fail('LAMINADO_SINGLETON_SLOT_OCCUPIED', 'An existing Laminado active/catalog row prevents the insert-only TEST_ONLY fixture. Existing rows are never deactivated.');
  }
  const unitResult = await client.query('SELECT id,code,name,is_active FROM public.material_units WHERE code=$1 ORDER BY id FOR SHARE', [REQUIRED_REFERENCE_UNIT.code]);
  if (unitResult.rowCount !== 1 || unitResult.rows[0].is_active !== true) {
    fail('UNIT_REFERENCE_INVALID', 'A unique active canonical KG unit is required; no new or substituted unit will be created.');
  }
  const machineResult = await client.query('SELECT id,code,is_active,status,machine_number FROM public.extruders WHERE code=$1 AND machine_number=$2 FOR SHARE',
    [catalog.referenceRequirements.activeExtruderCode, catalog.referenceRequirements.activeExtruderMachineNumber]);
  if (machineResult.rowCount !== 1 || machineResult.rows[0].is_active !== true || machineResult.rows[0].status !== 'ACTIVE' ||
      Number(machineResult.rows[0].machine_number) !== EXTRUDER_MACHINE_NUMBER) {
    fail('EXTRUDER_REFERENCE_INVALID', 'The exact active Extruder 2 reference required by this TEST_ONLY fixture is unavailable.');
  }
  const subareaResult = await client.query(`
    SELECT s.id,s.nomenclature,s.is_active
      FROM public.subareas s JOIN public.areas a ON a.id=s.area_id
     WHERE a.code='TELARES' AND s.nomenclature=$1 AND s.is_active=TRUE AND s.deleted_at IS NULL
     ORDER BY s.id FOR SHARE OF s
  `, [catalog.referenceRequirements.activeTelaresRollSubareaNomenclature]);
  if (subareaResult.rowCount !== 1) fail('TELARES_ROLL_SUBAREA_REFERENCE_INVALID', 'A unique active Telares Rollo (TR) subarea is required; existing subareas are never created or changed.');
  const ptiWeightColumns = await client.query(`
    SELECT column_name,is_nullable FROM information_schema.columns
     WHERE table_schema='public' AND table_name='pti_products'
       AND column_name IN ('unit_weight_kg','empty_spool_weight_kg','unit_weight_includes_spool_tare')
  `);
  const ptiWeightSchema = new Map(ptiWeightColumns.rows.map((row) => [row.column_name, row.is_nullable]));
  if (catalog.referenceRequirements.ptiWeightMustBeNullable &&
      ['unit_weight_kg', 'empty_spool_weight_kg', 'unit_weight_includes_spool_tare'].some((column) => ptiWeightSchema.get(column) !== 'YES')) {
    fail('PTI_WEIGHT_SCHEMA_UNSUPPORTED', 'The schema must support explicit nullable PTI weight fields before any fixture write.');
  }
  return { unitId: Number(unitResult.rows[0].id), extruderId: Number(machineResult.rows[0].id), subareaId: Number(subareaResult.rows[0].id) };
}

async function assertInsertSchema(client) {
  for (const [table, requiredColumns] of Object.entries(INSERT_REQUIRED_COLUMNS)) {
    if (!INSERT_TABLE_ALLOWLIST.includes(table)) fail('INSERT_TABLE_ALLOWLIST_MISMATCH', `Schema contract table escaped allowlist: ${table}.`);
    const result = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
      [table],
    );
    const existing = new Set(result.rows.map((row) => row.column_name));
    const missing = requiredColumns.filter((column) => !existing.has(column));
    if (missing.length) fail('INSERT_SCHEMA_UNSUPPORTED', `Required columns are missing at ${table}: ${missing.join(', ')}.`);
  }
  return true;
}

async function insertFixtureCatalog(client, catalog, referenceIds) {
  const rows = new Map(INSERT_TABLE_ALLOWLIST.map((table) => [table, []]));
  const insert = async (table, sql, params) => {
    if (!INSERT_TABLE_ALLOWLIST.includes(table)) fail('INSERT_TABLE_ALLOWLIST_MISMATCH', `Insert attempted outside fixed allowlist: ${table}.`);
    const result = await client.query(sql, params);
    if (result.rowCount !== 1) fail('INSERT_ROW_COUNT_INVALID', `Expected exactly one insert into ${table}.`);
    rows.get(table).push(result.rows[0]);
    return result.rows[0];
  };
  const r = catalog.records;
  const family = await insert('material_families', `
    INSERT INTO public.material_families(uuid,code,name,description,is_active,version,created_at,updated_at)
    VALUES($1,$2,$3,$4,TRUE,1,NOW(),NOW()) RETURNING *
  `, [crypto.randomUUID(), r.family.code, r.family.name, `${catalog.namespace}; TEST_ONLY synthetic fixture family.`]);
  const materialCode = await insert('material_codes', `
    INSERT INTO public.material_codes(uuid,code,name,description,is_active,version,created_at,updated_at)
    VALUES($1,$2,$3,$4,TRUE,1,NOW(),NOW()) RETURNING *
  `, [crypto.randomUUID(), r.materialCode.code, r.materialCode.name, `${catalog.namespace}; TEST_ONLY synthetic material code.`]);
  const material = await insert('materials', `
    INSERT INTO public.materials(uuid,family_id,material_code_id,internal_consecutive,internal_code,name,description,
      base_unit_id,stock_unit_id,traceability_level,minimum_stock,reorder_point,status,is_active,version,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,0,0,$10,TRUE,1,NOW(),NOW()) RETURNING *
  `, [crypto.randomUUID(), family.id, materialCode.id, r.material.internal_consecutive, r.material.internal_code, r.material.name,
    r.material.description, referenceIds.unitId, r.material.traceability_level, r.material.status]);
  const formula = await insert('formulas', `
    INSERT INTO public.formulas(code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,
      allowed_extruders,restricted_extruders,is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7::json,$8::json,TRUE,$9,$10,NOW(),NOW()) RETURNING *
  `, [r.formula.code, r.formula.name, r.formula.description, r.formula.batch_size_kg, r.formula.expected_yield_pieces,
    r.formula.expected_yield_kg, JSON.stringify([referenceIds.extruderId]), JSON.stringify(r.formula.restricted_extruders),
    r.formula.cost_index, r.formula.extruder_assignment_mode]);
  const ingredient = await insert('formula_ingredients', `
    INSERT INTO public.formula_ingredients(formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,
      is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
    VALUES($1,$2,NULL,$3,$4,$5,FALSE,'[]'::json,NOW(),NOW()) RETURNING *
  `, [formula.id, material.id, r.formulaIngredient.quantity, r.formulaIngredient.percentage, r.formulaIngredient.unit]);
  const extrusionPti = await insert('pti_products', `
    INSERT INTO public.pti_products(code,name,specifications,extrusion_machine_number,extrusion_machine_id,
      telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,transformed_cost_index,
      unit_weight_kg,empty_spool_weight_kg,unit_weight_includes_spool_tare,unit_price,formula_id,material_id,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,NULL,$7,NULL,NULL,10,NULL,1,$8,$9,$10,0,$11,NULL,TRUE,NOW(),NOW()) RETURNING *
  `, [r.pti.extrusion.code, r.pti.extrusion.name, r.pti.extrusion.specifications, r.pti.extrusion.extrusion_machine_number,
    referenceIds.extruderId, r.pti.extrusion.telares_subarea_code, r.pti.extrusion.color, r.pti.extrusion.unit_weight_kg,
    r.pti.extrusion.empty_spool_weight_kg, r.pti.extrusion.unit_weight_includes_spool_tare, formula.id]);
  const laminatedPti = await insert('pti_products', `
    INSERT INTO public.pti_products(code,name,specifications,extrusion_machine_number,extrusion_machine_id,
      telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,transformed_cost_index,
      unit_weight_kg,empty_spool_weight_kg,unit_weight_includes_spool_tare,unit_price,formula_id,material_id,is_active,created_at,updated_at)
    VALUES($1,$2,$3,NULL,NULL,NULL,NULL,$4,NULL,NULL,10,NULL,1,NULL,NULL,NULL,0,NULL,NULL,TRUE,NOW(),NOW()) RETURNING *
  `, [r.pti.laminado.code, r.pti.laminado.name, r.pti.laminado.specifications, r.pti.laminado.color]);
  const extruderFormula = await insert('extrusoras_formulas', `
    INSERT INTO public.extrusoras_formulas(extruder_id,formula_id,is_allowed,notes,created_at,updated_at)
    VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *
  `, [referenceIds.extruderId, formula.id, `${catalog.namespace}; FIXED synthetic formula for existing Extruder 2 only.`]);

  const bom = await insert('production_boms', `
    INSERT INTO public.production_boms(code,name,description,target_width_cm,target_weight_g_per_m,warp_density,weft_density,
      output_product_name,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_denier,
      tensile_strength_lb,units_per_pallet,packaging_type,output_weight_kg,is_provisional,expected_output_quantity,
      expected_output_unit,standard_output_meters,default_route,allowed_routes,ounces_yd2,fabric_type,tape_color,
      tape_denier,tape_width_mm,weft_denier,warp_denier,cost_transformation_index,general_considerations,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'ROLLO_TELA','TEST_ONLY',NULL,'CM',NULL,NULL,NULL,NULL,NULL,FALSE,1,'ROLLO',$10,
      $11::json,$12::json,NULL,'TUBULAR','N/A',NULL,NULL,NULL,NULL,1,$3,TRUE,NOW(),NOW()) RETURNING *
  `, [r.bom.code, r.bom.name, r.bom.description, r.bom.target_width_cm, r.bom.target_weight_g_per_m,
    r.bom.warp_density, r.bom.weft_density, r.bom.output_product_name, referenceIds.subareaId,
    r.bom.standard_output_meters, JSON.stringify(r.bom.default_route), JSON.stringify(r.bom.allowed_routes)]);
  const bomItem = await insert('production_bom_items', `
    INSERT INTO public.production_bom_items(bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,
      consumption_per_meter,consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
    VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW()) RETURNING *
  `, [bom.id, r.bomItem.role, extrusionPti.id, r.bomItem.ratio_percentage, r.bomItem.consumption_g_per_m,
    r.bomItem.consumption_per_meter, r.bomItem.consumption_per_meter_unit, r.bomItem.required_quantity,
    r.bomItem.required_unit, `${catalog.namespace}; single TEST_ONLY extrusion PTI in BOM.`]);
  const requirements = {
    ...resolveFixtureReferences(catalog, { extruderId: referenceIds.extruderId, bomId: Number(bom.id) }).laminadoSpecification.loom_roll_requirements,
  };
  const laminadoSpec = await insert('laminado_specifications', `
    INSERT INTO public.laminado_specifications(code,output_pti_code,configuration_status,is_catalog_master,name,description,
      lamination_type,target_width_cm,coating_grammage_g_per_m2,output_product_name,expected_output_quantity,
      expected_output_unit,standard_output_meters,standard_waste_percentage,cost_transformation_index,
      loom_roll_requirements,is_active,created_at,updated_at)
    VALUES($1,$2,'ACTIVA',FALSE,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,TRUE,NOW(),NOW()) RETURNING *
  `, [r.laminadoSpecification.code, laminatedPti.code, r.laminadoSpecification.name, r.laminadoSpecification.description,
    r.laminadoSpecification.lamination_type, r.laminadoSpecification.target_width_cm,
    r.laminadoSpecification.coating_grammage_g_per_m2, r.laminadoSpecification.output_product_name,
    r.laminadoSpecification.expected_output_quantity, r.laminadoSpecification.expected_output_unit,
    r.laminadoSpecification.standard_output_meters, r.laminadoSpecification.standard_waste_percentage,
    r.laminadoSpecification.cost_transformation_index, JSON.stringify(requirements)]);
  const laminatedRecipe = await insert('laminado_specification_materials', `
    INSERT INTO public.laminado_specification_materials(laminado_spec_id,material_id,quantity,unit,notes,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,NOW(),NOW()) RETURNING *
  `, [laminadoSpec.id, material.id, r.laminadoSpecificationMaterial.quantity, r.laminadoSpecificationMaterial.unit,
    r.laminadoSpecificationMaterial.notes]);

  const insertedRows = new Map();
  for (const [table, tableRows] of rows) {
    const contract = MASTER_DATA_TABLES.find((entry) => entry.table === table);
    const v3Columns = contract.immutableCols || contract.protectedColumns;
    insertedRows.set(table, { count: tableRows.length, rawRows: tableRows,
      v3: tableRows.map((row) => hashProjection(row, v3Columns)) });
  }
  return { insertedRows, insertedIds: { familyId: Number(family.id), materialCodeId: Number(materialCode.id), materialId: Number(material.id),
    formulaId: Number(formula.id), ingredientId: Number(ingredient.id), extrusionPtiId: Number(extrusionPti.id),
    laminatedPtiId: Number(laminatedPti.id), extruderFormulaId: Number(extruderFormula.id), bomId: Number(bom.id),
    bomItemId: Number(bomItem.id), laminadoSpecificationId: Number(laminadoSpec.id), laminadoRecipeId: Number(laminatedRecipe.id) } };
}

function buildProjectionInsertedRows(rawInsertedRows, historicalBaseline) {
  const result = new Map();
  for (const table of INSERT_TABLE_ALLOWLIST) {
    const inserted = rawInsertedRows.get(table);
    const contract = MASTER_DATA_TABLES.find((entry) => entry.table === table);
    const v3Columns = contract.immutableCols || contract.protectedColumns;
    const historicalTable = historicalBaseline.tables.find((entry) => entry.table === table);
    const v2Columns = historicalTable.protectedColumns || historicalTable.immutableCols;
    result.set(table, { count: inserted.count,
      // Row-set transitions are canonicalized as sorted multisets. Keep the
      // inserted-row manifest in the same order so the sealed row-level
      // evidence remains byte-for-byte comparable even when INSERT RETURNING
      // order differs from the fingerprint query's primary-key order.
      v3: inserted.rawRows.map((row) => hashProjection(row, v3Columns)).sort(),
      v2: inserted.rawRows.map((row) => hashProjection(row, v2Columns)).sort(),
    });
  }
  return result;
}

function buildTableDeltas(insertedRows) {
  const delta = Object.fromEntries(INSERT_TABLE_ALLOWLIST.map((table) => [table, insertedRows.get(table)?.count || 0]));
  assertExactDeltaCounts(delta);
  return delta;
}

function serializeSnapshot(fingerprint, rowHashes) {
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
      protectedColumns: table.protectedColumns || MASTER_DATA_TABLES.find((contract) => contract.table === table.table).immutableCols,
      rowHashes: rowHashes.get(table.table),
    })),
  };
}

async function takeSnapshot(client, historicalBaseline) {
  const historicalV2 = await admin.fingerprintHistoricalV2(client, historicalBaseline);
  const historicalV2Rows = await readRowHashSnapshots(client, MASTER_DATA_TABLES, { historical: true, historicalBaseline });
  const operationalV3 = await admin.fingerprintCandidateV3(client);
  const operationalV3Rows = await readRowHashSnapshots(client, MASTER_DATA_TABLES);
  for (const table of MASTER_DATA_TABLES) {
    if (historicalV2Rows.get(table.table)?.length !== historicalV2.tables.find((item) => item.table === table.table)?.rowCount ||
        operationalV3Rows.get(table.table)?.length !== operationalV3.tables.find((item) => item.table === table.table)?.rowCount) {
      fail('ROW_SNAPSHOT_COUNT_MISMATCH', `Per-row fingerprint count differs from table fingerprint at ${table.table}.`);
    }
  }
  return {
    historicalV2,
    historicalV2Rows,
    operationalV3,
    operationalV3Rows,
  };
}

function compareSnapshots(before, after, insertedRows) {
  const deltas = buildTableDeltas(insertedRows);
  const v2Before = serializeSnapshot(before.historicalV2, before.historicalV2Rows);
  const v2After = serializeSnapshot(after.historicalV2, after.historicalV2Rows);
  const v3Before = serializeSnapshot(before.operationalV3, before.operationalV3Rows);
  const v3After = serializeSnapshot(after.operationalV3, after.operationalV3Rows);
  for (const table of MASTER_DATA_TABLES) {
    const expected = deltas[table.table] || 0;
    const inserted = insertedRows.get(table.table) || { v2: [], v3: [] };
    assertInsertOnlySnapshot({ beforeRows: before.historicalV2Rows.get(table.table), afterRows: after.historicalV2Rows.get(table.table),
      insertedRowHashes: inserted.v2, expectedDelta: expected, table: table.table, label: 'historical-v2' });
    assertInsertOnlySnapshot({ beforeRows: before.operationalV3Rows.get(table.table), afterRows: after.operationalV3Rows.get(table.table),
      insertedRowHashes: inserted.v3, expectedDelta: expected, table: table.table, label: 'operational-v3' });
    const beforeV2 = before.historicalV2.tables.find((item) => item.table === table.table);
    const afterV2 = after.historicalV2.tables.find((item) => item.table === table.table);
    const beforeV3 = before.operationalV3.tables.find((item) => item.table === table.table);
    const afterV3 = after.operationalV3.tables.find((item) => item.table === table.table);
    if (beforeV2.rowCount + expected !== afterV2.rowCount || beforeV3.rowCount + expected !== afterV3.rowCount ||
        (expected === 0 && (beforeV2.sha256 !== afterV2.sha256 || beforeV3.sha256 !== afterV3.sha256))) {
      fail('FINGERPRINT_DELTA_MISMATCH', `Historical or operational fingerprint delta differs from the allowlist at ${table.table}.`);
    }
  }
  return { deltas, v2Before, v2After, v3Before, v3After };
}

async function loadBaselineInputs(directory, protectedEnv) {
  const pinned = transition.loadPinnedBaseline(directory);
  const candidateArtifactFile = readRegularProtectedFile(transition.candidateArtifactPath(directory));
  const initReportFile = readRegularProtectedFile(operating.getInitReportPath(directory));
  const priorOperatingFile = readRegularProtectedFile(operating.getOperatingBaselinePath(directory));
  validateBaselineDocuments({
    directory,
    protectedEnv,
    baseline: pinned.baseline,
    baselineFileSha256: pinned.fileSha256,
    candidateArtifact: candidateArtifactFile.document,
    candidateArtifactFileSha256: candidateArtifactFile.sha256,
    initializationReport: initReportFile.document,
    initializationReportFileSha256: initReportFile.sha256,
    priorOperatingSeal: priorOperatingFile.document,
    priorOperatingSealFileSha256: priorOperatingFile.sha256,
  });
  return {
    baseline: pinned.baseline,
    baselineFileSha256: pinned.fileSha256,
    candidateArtifact: candidateArtifactFile.document,
    candidateArtifactFileSha256: candidateArtifactFile.sha256,
    initializationReport: initReportFile.document,
    initializationReportFileSha256: initReportFile.sha256,
    priorOperatingSeal: priorOperatingFile.document,
    priorOperatingSealBytes: priorOperatingFile.bytes,
    priorOperatingSealFileSha256: priorOperatingFile.sha256,
  };
}

async function runBaselineExtension({ executionKey, directory = getProtectedArtifactDirectory(), clientFactory = (config) => new Client(config) } = {}) {
  const catalog = buildFixtureCatalog(executionKey);
  assertFixtureCatalog(catalog);
  assertProtectedDirectory(directory);
  const outputPath = getExtensionArtifactPath(directory);
  try {
    fs.lstatSync(outputPath);
    fail('EXTENSION_SEAL_COLLISION', 'Baseline extension file already exists; existing seal is never replaced.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const protectedEnv = transition.loadProtectedConfig(directory);
  let client;
  let transactionOpen = false;
  let committed = false;
  try {
    const pinned = await loadBaselineInputs(directory, protectedEnv);
    client = clientFactory(admin.connectionConfig(protectedEnv));
    await client.connect();
    await client.query(TRANSACTION_SQL);
    transactionOpen = true;
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-cert-baseline-extension-v1'))");
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    for (const table of MASTER_DATA_TABLES) {
      if (!INSERT_TABLE_ALLOWLIST.includes(table.table) && !Object.hasOwn(EXPECTED_DELTA, table.table)) continue;
      await client.query(`LOCK TABLE public.${quoteIdentifier(table.table)} IN SHARE ROW EXCLUSIVE MODE`);
    }
    const guardBefore = assertGuardCount(await readGuardCount(client), 'before writes');
    const before = await takeSnapshot(client, pinned.baseline);
    assertFingerprintMatches(before.operationalV3, pinned.priorOperatingSeal.operatingFingerprint, 'Live pre-extension v3 fingerprint');
    assertFingerprintMatches(before.historicalV2, pinned.priorOperatingSeal.transitionEvidence.historicalAfterV2, 'Live pre-extension historical v2 fingerprint');
    assertHistoricalRowsMatchPriorSeal(before.historicalV2Rows, pinned.priorOperatingSeal.transitionEvidence.historicalAfterV2.tables, 'Live pre-extension historical v2 row snapshot');

    const referenceIds = await assertExactReferenceRows(client, catalog);
    await assertInsertSchema(client);
    const inserted = await insertFixtureCatalog(client, catalog, referenceIds);
    const insertedRows = buildProjectionInsertedRows(inserted.insertedRows, pinned.baseline);
    const tableDeltas = buildTableDeltas(insertedRows);
    const after = await takeSnapshot(client, pinned.baseline);
    const snapshotComparison = compareSnapshots(before, after, insertedRows);
    const historicalOriginalRows = new Map(pinned.priorOperatingSeal.transitionEvidence.historicalBaselineV2.tables.map((table) => [table.table, table.rowHashes]));
    for (const table of MASTER_DATA_TABLES) {
      const afterRows = after.historicalV2Rows.get(table.table);
      const extrasBeyondHistorical = subtractMultiset(afterRows, historicalOriginalRows.get(table.table) || [], `original-historical.${table.table}`);
      const beforeCount = before.historicalV2Rows.get(table.table).length;
      if (extrasBeyondHistorical.length !== beforeCount + (tableDeltas[table.table] || 0) - (historicalOriginalRows.get(table.table) || []).length) {
        fail('HISTORICAL_BASELINE_LINEAGE_MISMATCH', `Historical original row multiset or exact extension delta differs at ${table.table}.`);
      }
    }
    const guardAfter = assertGuardCount(await readGuardCount(client), 'after writes');
    await admin.assertTarget(client, protectedEnv);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    const document = sealExtensionDocument({
      protectedEnv,
      priorOperatingSealBytes: pinned.priorOperatingSealBytes,
      priorOperatingSealFileSha256: pinned.priorOperatingSealFileSha256,
      before: { ...before, ...snapshotComparison, referenceIds },
      after: { ...after, ...snapshotComparison },
      catalog,
      insertedRows,
      insertedIds: inserted.insertedIds,
      tableDeltas,
      guardTriggers: { before: guardBefore, after: guardAfter },
    });

    await client.query('COMMIT');
    transactionOpen = false;
    committed = true;
    let output;
    try {
      output = writeExtensionSealOnce(document, directory);
    } catch (error) {
      const sealError = new Error(`Database extension committed, but its separate write-once seal could not be published: ${error.message}`);
      sealError.code = 'EXTENSION_COMMITTED_SEAL_WRITE_FAILED';
      sealError.committed = true;
      throw sealError;
    }
    return { document, output, committed };
  } catch (error) {
    if (transactionOpen && client?._connected) await client.query('ROLLBACK').catch(() => {});
    const safeError = new Error(transition.redactCredentialValues(error.message, protectedEnv));
    safeError.code = error.code;
    safeError.committed = committed;
    throw safeError;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
}

function parseCliArgs(args) {
  if (!Array.isArray(args) || args.length !== 3 || args[0] !== '--commit' || args[1] !== '--execution-key') {
    fail('CLI_ARGUMENTS_INVALID', 'Usage: node industrial-certification-baseline-extension.v1.cjs --commit --execution-key <UUID>.');
  }
  return { executionKey: normalizeExecutionKey(args[2]) };
}

if (require.main === module) {
  try {
    const { executionKey } = parseCliArgs(process.argv.slice(2));
    runBaselineExtension({ executionKey }).then(({ document, output }) => {
      process.stdout.write(`${JSON.stringify({
        extensionArtifact: output.file,
        extensionArtifactSha256: output.fileSha256,
        previousOperatingSealPreserved: true,
        historicalBaselineRows: document.extensionEvidence.priorHistoricalBaseline.totalMasterRows,
        operationalV3RowsBefore: document.extensionEvidence.operationalV3.before.totalMasterRows,
        operationalV3RowsAfter: document.extensionEvidence.operationalV3.after.totalMasterRows,
        guardTriggersBefore: document.extensionEvidence.guards.before,
        guardTriggersAfter: document.extensionEvidence.guards.after,
        fixtureNamespace: document.fixtureNamespace,
        writeOnce: true,
      }, null, 2)}\n`);
    }).catch((error) => {
      process.stderr.write(`Industrial certification baseline extension failed closed (${error.code || 'CHECK_FAILED'}): ${transition.redactCredentialValues(error.message)}\n`);
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`Industrial certification baseline extension failed closed (${error.code || 'CHECK_FAILED'}): ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  CONTRACT_VERSION,
  EXTENSION_FORMAT,
  EXTENSION_FILE_NAME,
  EXTENSION_NAMESPACE_PREFIX,
  TRANSACTION_SQL,
  INSERT_TABLE_ALLOWLIST,
  EXPECTED_DELTA,
  UNSEEDED_CATALOG_DESIGN,
  buildFixtureCatalog,
  assertFixtureCatalog,
  resolveFixtureReferences,
  buildProjectionInsertedRows,
  getExtensionArtifactPath,
  hashProjection,
  readRowHashSnapshots,
  subtractMultiset,
  assertInsertOnlySnapshot,
  assertExactDeltaCounts,
  sealExtension,
  verifyExtensionSeal,
  assertExtensionSealContract,
  assertRowSnapshot,
  assertHashList,
  assertInsertSchema,
  readAndVerifyExtension,
  assertLiveFingerprintMatchesExtension,
  sealExtensionDocument,
  writeExtensionSealOnce,
  parseCliArgs,
  runBaselineExtension,
};
