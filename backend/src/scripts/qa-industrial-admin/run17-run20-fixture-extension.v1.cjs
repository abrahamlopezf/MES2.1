'use strict';

// Offline, append-only preparation contract for RUN-17 and RUN-20.
// This module has no PostgreSQL, HTTP, QR-issuance, or filesystem side effects.
// Operational identities (QRs, racks, rolls, orders, movements and custody)
// must still be produced and verified by their real application workflows.

const { createHash } = require('node:crypto');
const fixturePlans = require('./industrial-scenario-fixtures.v1.cjs');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const FORMAT = 'traceflow-qa-industrial-run17-run20-fixture-extension';
const VERSION = 1;
const HISTORICAL_SHA256 = '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d';
const SHA256 = /^[a-f0-9]{64}$/i;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

// These are the only columns a future additive TEST_ONLY seeder may insert.
// IDs and timestamps are generated/resolved by PostgreSQL; the contract never
// contains numeric database IDs. Existing rows are never updated or deleted.
const INSERT_COLUMN_ALLOWLIST = Object.freeze({
  material_families: Object.freeze(['code', 'name', 'description', 'is_active', 'created_at', 'updated_at']),
  material_codes: Object.freeze(['code', 'name', 'description', 'is_active', 'created_at', 'updated_at']),
  materials: Object.freeze([
    'family_id', 'material_code_id', 'internal_consecutive', 'internal_code', 'name', 'description',
    'base_unit_id', 'stock_unit_id', 'traceability_level', 'minimum_stock', 'status', 'is_active',
    'created_at', 'updated_at',
  ]),
  pti_products: Object.freeze([
    'code', 'name', 'specifications', 'extrusion_machine_number', 'extrusion_machine_id',
    'telares_subarea_code', 'tape_type', 'color', 'denier', 'tape_count', 'tape_count_tolerance',
    'tape_width_mm', 'transformed_cost_index', 'unit_weight_kg', 'empty_spool_weight_kg',
    'unit_weight_includes_spool_tare', 'unit_price', 'formula_id', 'material_id', 'is_active',
    'created_at', 'updated_at',
  ]),
  production_boms: Object.freeze([
    'code', 'name', 'subarea_id', 'product_kind', 'output_color', 'output_width_value',
    'output_width_unit', 'output_denier', 'output_weight_kg', 'is_provisional', 'description',
    'target_width_cm', 'target_weight_g_per_m', 'output_product_name', 'expected_output_quantity',
    'expected_output_unit', 'standard_output_meters', 'default_route', 'allowed_routes',
    'fabric_type', 'tape_color', 'is_active', 'created_at', 'updated_at',
  ]),
  production_bom_items: Object.freeze([
    'bom_id', 'role', 'pti_product_id', 'material_id', 'ratio_percentage', 'consumption_g_per_m',
    'consumption_per_meter', 'consumption_per_meter_unit', 'required_quantity', 'required_unit',
    'notes', 'created_at', 'updated_at',
  ]),
  looms: Object.freeze([
    'code', 'name', 'model', 'type', 'rpm', 'status', 'current_bom_id', 'loom_number',
    'creel_capacity_spools', 'current_spools_count', 'current_wip_kg', 'total_rolls_produced',
    'is_active', 'subarea_id', 'specifications', 'supported_pti_types', 'supported_bom_ids',
    'created_at', 'updated_at',
  ]),
  laminado_specifications: Object.freeze([
    'code', 'output_pti_code', 'configuration_status', 'is_catalog_master', 'name', 'description',
    'lamination_type', 'target_width_cm', 'coating_grammage_g_per_m2', 'output_product_name',
    'expected_output_quantity', 'expected_output_unit', 'standard_output_meters',
    'standard_waste_percentage', 'cost_transformation_index', 'loom_roll_requirements',
    'is_active', 'created_at', 'updated_at',
  ]),
  laminado_specification_materials: Object.freeze([
    'laminado_spec_id', 'material_id', 'quantity', 'unit', 'notes', 'created_at', 'updated_at',
  ]),
});

// Workflow-created rows are intentionally not part of INSERT_COLUMN_ALLOWLIST.
const WORKFLOW_GENERATED = Object.freeze({
  'RUN-17': Object.freeze([
    'qr_batches and qr_codes: official QR batch issuance and lookup',
    'pti_racks and inventory/traceability/custody: extrusion and rack-weighing workflows',
    'QR traceability events: emitted by the official QR/production workflows',
  ]),
  'RUN-20': Object.freeze([
    'source PTI/rack/QR: real synthetic extrusion and rack transfer workflow',
    'viajero_rolls, output roll genealogy and source QR: real Telares production workflow',
    'corte_laminado_orders and picked items: Corte application workflow',
    'WIP inventory, traceable material QR, lots and consumption movements: receipt/transfer/transform workflows',
    'two virgin output QR codes and QR events: official QR batch workflow',
    'multi-output transform and idempotent retry: visible Laminado UI workflow',
  ]),
});

const CODE_COLLISION_PROBES = Object.freeze({
  'RUN-17': Object.freeze([
    ['pti_products', 'code', 'scannedPti.code'],
    ['pti_products', 'code', 'compatiblePti.code'],
    ['production_boms', 'code', 'bom.code'],
    ['looms', 'code', 'access.loomRef'],
    ['pti_racks', 'rack_code', 'access.rackRef'],
    ['pti_racks', 'qr_code', 'inputQr.qrRef'],
    ['qr_codes', 'qr_code', 'inputQr.qrRef'],
  ]),
  'RUN-20': Object.freeze([
    ['material_families', 'code', 'recipeWip.materialFamilyCode'],
    ['material_codes', 'code', 'recipeWip.materialCatalogCode'],
    ['materials', 'internal_code', 'recipeWip.materialInternalCode'],
    ['pti_products', 'code', 'sourcePti.code'],
    ['production_boms', 'code', 'inputBom.code'],
    ['laminado_specifications', 'code', 'specification.code'],
    ['laminado_specifications', 'output_pti_code', 'specification.outputPtiCode'],
    ['qr_codes', 'qr_code', 'sourceRoll.qrRef'],
    ['qr_codes', 'qr_code', 'outputs[].qrRef'],
    ['viajero_rolls', 'qr_code', 'sourceRoll.qrRef'],
    ['corte_laminado_orders', 'order_number', 'sourceRoll.pickedOrderRef'],
  ]),
});

const EXPECTED_CATALOG_ROW_COUNTS = Object.freeze({
  material_families: 1,
  material_codes: 1,
  materials: 1,
  pti_products: 3,
  production_boms: 2,
  production_bom_items: 2,
  looms: 1,
  laminado_specifications: 1,
  laminado_specification_materials: 1,
});

const REQUIRED_PARENT = Object.freeze({
  historicalRows: 187,
  historicalSha256: HISTORICAL_SHA256,
  protectedGuards: 60,
  insertOnly: true,
  target: TARGET_IDENTITY,
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : canonicalJson(value), 'utf8');
  return createHash('sha256').update(bytes).digest('hex');
}

function deriveExecutionKey(parentPayloadSha256, runId) {
  if (!SHA256.test(String(parentPayloadSha256 || '')) || !['RUN-17', 'RUN-20'].includes(runId)) {
    fail('PARENT_SEAL_INVALID', 'Fixture keys require the sealed v3 parent hash and RUN-17/RUN-20 identity.');
  }
  // Ten hex characters fit every natural-key column in this package. A live
  // read-only collision probe remains mandatory before any insertion.
  return sha256(`${parentPayloadSha256}:${runId}`).slice(0, 10).toUpperCase();
}

function assertParentSeal(parentSeal) {
  const target = parentSeal?.target;
  if (parentSeal?.status !== 'SEALED' || parentSeal?.contractVersion !== 3 ||
      !SHA256.test(String(parentSeal?.fileSha256 || '')) || !SHA256.test(String(parentSeal?.payloadSha256 || '')) ||
      target?.database !== TARGET_IDENTITY.database || target?.host !== TARGET_IDENTITY.host ||
      Number(target?.port) !== TARGET_IDENTITY.port || target?.marker !== TARGET_IDENTITY.marker ||
      !UUID.test(String(target?.instanceId || '')) || parentSeal?.guards?.active !== true ||
      parentSeal?.guards?.count !== REQUIRED_PARENT.protectedGuards ||
      parentSeal?.historical?.rowCount !== REQUIRED_PARENT.historicalRows ||
      parentSeal?.historical?.sha256 !== REQUIRED_PARENT.historicalSha256 ||
      parentSeal?.historical?.preserved !== true || !SHA256.test(String(parentSeal?.operationalFingerprint || ''))) {
    fail('PARENT_SEAL_INVALID', 'RUN-17/RUN-20 require the exact sealed v3 QA parent, historical baseline, instance ID and 60 active guards.');
  }
  return Object.freeze({
    status: parentSeal.status,
    contractVersion: parentSeal.contractVersion,
    fileSha256: parentSeal.fileSha256,
    payloadSha256: parentSeal.payloadSha256,
    operationalFingerprint: parentSeal.operationalFingerprint,
    target: Object.freeze({ ...target }),
  });
}

function collectCollisionKeys(runId, fixtureValues) {
  const keyValue = (path) => path.split('.').reduce((value, part) => value?.[part], fixtureValues);
  return CODE_COLLISION_PROBES[runId].flatMap(([table, column, path]) => {
    if (path === 'outputs[].qrRef') return (fixtureValues.outputs || []).map((output) => ({ table, column, value: output.qrRef }));
    return [{ table, column, value: keyValue(path) }];
  }).map((item) => Object.freeze(item));
}

function assertRun20ColumnContract(run) {
  const fixture = run?.plan?.fixtureValues;
  const bomCode = fixture?.inputBom?.code;
  const specificationCode = fixture?.specification?.code;
  const outputPtiCode = fixture?.specification?.outputPtiCode;
  const limits = fixturePlans.RUN20_COLUMN_LIMITS;
  if (!fixture || typeof bomCode !== 'string' || bomCode.length > limits.productionBomCode ||
      typeof specificationCode !== 'string' || specificationCode.length > limits.laminatedSpecificationCode ||
      typeof outputPtiCode !== 'string' || outputPtiCode.length > limits.laminatedOutputPtiCode ||
      fixture.sourceRoll?.bomRef !== bomCode || fixture.specification?.allowedBomRef !== bomCode ||
      fixture.sourcePti?.formulaRef !== 'PARENT_V8.RUN12.formula.code' ||
      !bomCode.startsWith('TEST_ONLY-RUN20-') || !outputPtiCode.startsWith('TEST_ONLY-RUN20-') ||
      !run.collisionKeys?.some((row) => row.table === 'production_boms' && row.column === 'code' && row.value === bomCode)) {
    fail('RUN20_COLUMN_CONTRACT_INVALID', 'RUN-20 BOM/output PTI codes must fit their varchar(50) columns and preserve exact BOM/formula bindings.');
  }
  return true;
}

function buildFixturePackagePlan(parentSeal) {
  const parent = assertParentSeal(parentSeal);
  const executionKeys = {};
  const runs = {};
  for (const runId of ['RUN-17', 'RUN-20']) {
    const executionKey = deriveExecutionKey(parent.payloadSha256, runId);
    const plan = fixturePlans.buildFixturePlan(runId, executionKey);
    if (plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || plan.fixtureValues?.testOnly !== true || plan.databaseWrites !== false) {
      fail('SCENARIO_PLAN_INVALID', `${runId} synthetic plan is not valid, TEST_ONLY and offline: ${plan.blockers.join('; ')}`);
    }
    executionKeys[runId] = executionKey;
    runs[runId] = Object.freeze({
      fixtureId: plan.fixtureId,
      namespace: plan.namespace,
      plan,
      collisionKeys: Object.freeze(collectCollisionKeys(runId, plan.fixtureValues)),
      workflowGenerated: WORKFLOW_GENERATED[runId],
    });
    if (runId === 'RUN-20') assertRun20ColumnContract(runs[runId]);
  }
  const body = {
    format: FORMAT,
    version: VERSION,
    status: 'PLAN_ONLY',
    target: parent.target,
    parentSeal: parent,
    executionKeys,
    insertColumnAllowlist: INSERT_COLUMN_ALLOWLIST,
    insertOnly: true,
    updateDeleteTruncate: false,
    databaseWrites: false,
    runs,
  };
  return Object.freeze({ ...body, planSha256: sha256(body) });
}

function assertCollisionReadback(packagePlan, readback) {
  if (!packagePlan || packagePlan.format !== FORMAT || packagePlan.status !== 'PLAN_ONLY' ||
      readback?.source !== 'READ_ONLY_SCHEMA_AND_ROW_CHECK' || readback?.targetInstanceId !== packagePlan.target.instanceId ||
      !Array.isArray(readback.rows)) {
    fail('COLLISION_READBACK_INVALID', 'Collision check must be a read-only, instance-bound application/database readback.');
  }
  assertRun20ColumnContract(packagePlan.runs['RUN-20']);
  const collisions = [];
  for (const run of Object.values(packagePlan.runs)) {
    for (const wanted of run.collisionKeys) {
      const existing = readback.rows.filter((row) => row?.table === wanted.table && row?.column === wanted.column &&
        String(row?.value || '').toUpperCase() === String(wanted.value || '').toUpperCase());
      if (existing.length) collisions.push({ ...wanted, count: existing.length });
    }
  }
  if (collisions.length) fail('FIXTURE_IDENTITY_COLLISION', `Fixture natural keys already exist (${collisions.length} collisions); do not reuse or overwrite them.`);
  return Object.freeze({ verified: true, source: readback.source, targetInstanceId: readback.targetInstanceId,
    checked: Object.values(packagePlan.runs).reduce((sum, run) => sum + run.collisionKeys.length, 0), collisions: 0 });
}

function sealFixturePackagePlan(packagePlan, { collisionProof, transitionEvidence } = {}) {
  const planBody = packagePlan && Object.fromEntries(Object.entries(packagePlan).filter(([key]) => key !== 'planSha256'));
  if (!packagePlan || packagePlan.format !== FORMAT || packagePlan.status !== 'PLAN_ONLY' ||
      packagePlan.planSha256 !== sha256(planBody) ||
      collisionProof?.verified !== true || collisionProof?.collisions !== 0 ||
      collisionProof?.targetInstanceId !== packagePlan.target.instanceId) {
    fail('FIXTURE_PACKAGE_PRECONDITION_FAILED', 'Fixture package plan hash or read-only collision proof is invalid.');
  }
  assertRun20ColumnContract(packagePlan.runs['RUN-20']);
  const evidence = transitionEvidence || {};
  const guards = evidence.guards || {};
  const historical = evidence.historical || {};
  const integrity = evidence.integrity || {};
  const insertedRows = integrity.insertedRows;
  const insertedCounts = Object.fromEntries(Object.keys(EXPECTED_CATALOG_ROW_COUNTS).map((table) => [table, 0]));
  const insertedKeys = new Set();
  let insertedRowsValid = Array.isArray(insertedRows) && insertedRows.length ===
    Object.values(EXPECTED_CATALOG_ROW_COUNTS).reduce((sum, count) => sum + count, 0);
  if (insertedRowsValid) {
    for (const row of insertedRows) {
      const allowedColumns = INSERT_COLUMN_ALLOWLIST[row?.table];
      const key = `${row?.table}:${String(row?.naturalKey || '').toUpperCase()}`;
      const run = packagePlan.runs[row?.runId];
      if (!allowedColumns || !run || row?.testOnly !== true || row?.namespace !== run.namespace ||
          !Array.isArray(row?.insertedColumns) || row.insertedColumns.length === 0 ||
          row.insertedColumns.some((column) => !allowedColumns.includes(column)) ||
          new Set(row.insertedColumns).size !== row.insertedColumns.length ||
          (!String(row?.naturalKey || '').toUpperCase().includes(run.fixtureId.toUpperCase()) &&
            !(row.runId === 'RUN-20' && row.table === 'production_boms' &&
              row.naturalKey === run.plan.fixtureValues.inputBom.code &&
              String(row.naturalKey).startsWith('TEST_ONLY-RUN20-'))) ||
          !SHA256.test(String(row?.rowSha256 || '')) || insertedKeys.has(key)) {
        insertedRowsValid = false;
        break;
      }
      insertedKeys.add(key);
      insertedCounts[row.table] += 1;
    }
    insertedRowsValid = insertedRowsValid && Object.entries(EXPECTED_CATALOG_ROW_COUNTS)
      .every(([table, count]) => insertedCounts[table] === count);
  }
  const tableDeltas = integrity.tableDeltas;
  const exactTableDeltas = tableDeltas && Object.keys(tableDeltas).every((table) =>
    Object.prototype.hasOwnProperty.call(EXPECTED_CATALOG_ROW_COUNTS, table)) &&
    Object.entries(EXPECTED_CATALOG_ROW_COUNTS).every(([table, count]) => Number(tableDeltas[table]) === count);
  if (evidence.targetInstanceId !== packagePlan.target.instanceId || guards.active !== true ||
      guards.countBefore !== REQUIRED_PARENT.protectedGuards || guards.countAfter !== REQUIRED_PARENT.protectedGuards ||
      historical.preserved !== true || historical.rowCountBefore !== REQUIRED_PARENT.historicalRows ||
      historical.rowCountAfter !== REQUIRED_PARENT.historicalRows || historical.sha256Before !== REQUIRED_PARENT.historicalSha256 ||
      historical.sha256After !== REQUIRED_PARENT.historicalSha256 || integrity.protectedRowsUnchanged !== true ||
      !insertedRowsValid || !exactTableDeltas ||
      integrity.operationalFingerprintBefore !== packagePlan.parentSeal.operationalFingerprint ||
      integrity.operationalFingerprintAfter === packagePlan.parentSeal.operationalFingerprint ||
      !SHA256.test(String(integrity.operationalFingerprintAfter || ''))) {
    fail('FIXTURE_TRANSITION_EVIDENCE_INVALID', 'The extension may seal only after 60 guards, historical integrity, parent linkage and an additive TEST_ONLY transition are verified.');
  }
  const body = {
    format: FORMAT,
    version: VERSION,
    status: 'SEALED',
    target: packagePlan.target,
    parentSeal: packagePlan.parentSeal,
    planSha256: packagePlan.planSha256,
    collisionProof,
    transitionEvidence: evidence,
    expectedCatalogRowCounts: EXPECTED_CATALOG_ROW_COUNTS,
    insertColumnAllowlist: INSERT_COLUMN_ALLOWLIST,
    insertOnly: true,
    updateDeleteTruncate: false,
    databaseWrites: false,
  };
  return Object.freeze({ ...body, artifactSeal: Object.freeze({ algorithm: 'sha256', payloadSha256: sha256(body) }) });
}

function verifyFixturePackageSeal(document) {
  if (document?.format !== FORMAT || document?.version !== VERSION || document?.status !== 'SEALED' ||
      document?.artifactSeal?.algorithm !== 'sha256' || !SHA256.test(String(document.artifactSeal.payloadSha256 || ''))) return false;
  const body = Object.fromEntries(Object.entries(document).filter(([key]) => key !== 'artifactSeal'));
  return sha256(body) === document.artifactSeal.payloadSha256;
}

module.exports = {
  FORMAT,
  VERSION,
  REQUIRED_PARENT,
  INSERT_COLUMN_ALLOWLIST,
  EXPECTED_CATALOG_ROW_COUNTS,
  WORKFLOW_GENERATED,
  CODE_COLLISION_PROBES,
  deriveExecutionKey,
  assertRun20ColumnContract,
  buildFixturePackagePlan,
  assertCollisionReadback,
  sealFixturePackagePlan,
  verifyFixturePackageSeal,
};
