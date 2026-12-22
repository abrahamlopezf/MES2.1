'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SAFE_TABLES } = require('./exportMasterDataReadOnly');
const {
  IMPORT_ORDER,
  buildMasterDataInitializationManifest,
  getInitializationPreparationStatus,
  remapMasterDataRow,
  remapDeferredArrayReference,
  recordMasterDataIdMapping,
} = require('./masterDataInitializationPlan');

function sourceExport(overrides = {}) {
  const masterData = Object.fromEntries(IMPORT_ORDER.map((table) => [table, []]));
  return {
    sourceProfile: 'uat',
    exportComplete: true,
    snapshot: {
      schema: {
        exportComplete: true,
        requiredCatalogTables: [...IMPORT_ORDER],
        presentCatalogTables: [...IMPORT_ORDER],
        missingCatalogTables: [],
        missingRequiredTables: [],
        missingRequiredColumns: [],
        relationshipValidation: { allResolved: true, unresolvedCount: 0 },
        foreignKeys: [],
      },
      masterData,
      operationalCounts: { zeroOperationsVerified: true },
      rolePermissionAssignments: [{ role_id: 1, permission_id: 2 }],
      ...overrides,
    },
  };
}

test('initialization manifest requires a complete non-test Master Data contract and excludes source operations', () => {
  const plan = buildMasterDataInitializationManifest(sourceExport());
  assert.equal(getInitializationPreparationStatus(sourceExport()).status, 'READY_FOR_OWNER_APPROVAL');
  assert.equal(plan.sourceNumericIds, 'mapping-keys-only-never-inserted');
  assert.equal(plan.rolePermissionAssignmentsImported, 0);
  assert.equal(plan.accountPolicy, 'users-are-not-imported; approved accounts are provisioned separately');
  assert.ok(plan.importOrder.includes('materials'));
  assert.ok(plan.importOrder.includes('formula_ingredients'));
  assert.ok(plan.relationshipMappings.length === 0);

  assert.throws(() => buildMasterDataInitializationManifest({ ...sourceExport(), exportComplete: false }), (error) => error.code === 'MASTER_DATA_EXPORT_INCOMPLETE');
  const sourceWithOperations = sourceExport({ operationalCounts: { zeroOperationsVerified: false } });
  const operationSafePlan = buildMasterDataInitializationManifest(sourceWithOperations);
  assert.equal(operationSafePlan.sourceOperationCountsAreEvidenceOnly, true);
  assert.match(operationSafePlan.operationPolicy, /no operation rows/);
  assert.throws(() => buildMasterDataInitializationManifest({ ...sourceExport(), sourceProfile: 'test' }), (error) => error.code === 'MASTER_DATA_SOURCE_PROFILE_REJECTED');
  assert.equal(getInitializationPreparationStatus({ ...sourceExport(), exportComplete: false }).status, 'BLOCKED');
});

test('the UAT export can be packaged with only the two explicit tare fields pending and keeps exportComplete false', () => {
  const source = sourceExport();
  source.exportComplete = false;
  source.snapshot.schema.exportComplete = false;
  source.snapshot.schema.missingRequiredColumns = [
    { table: 'pti_products', column: 'empty_spool_weight_kg' },
    { table: 'pti_products', column: 'unit_weight_includes_spool_tare' },
  ];
  source.snapshot.operationalCounts = { zeroOperationsVerified: false, operationCounts: [{ table: 'inventories', rows: '16' }] };
  source.snapshot.masterData.pti_products = [{ id: 1, code: 'PTI-1', unit_weight_kg: 1 }];

  const status = getInitializationPreparationStatus(source);
  assert.equal(status.status, 'READY_FOR_OWNER_APPROVAL_WITH_PENDING_CONFIGURATION');
  assert.equal(status.manifest.sourceExportCompletePreserved, false);
  assert.deepEqual(status.manifest.pendingConfiguration, [
    'pti_products.empty_spool_weight_kg',
    'pti_products.unit_weight_includes_spool_tare',
  ]);
  assert.equal(Object.hasOwn(source.snapshot.masterData.pti_products[0], 'empty_spool_weight_kg'), false);
  assert.equal(Object.hasOwn(source.snapshot.masterData.pti_products[0], 'unit_weight_includes_spool_tare'), false);

  source.snapshot.schema.missingRequiredColumns.push({ table: 'materials', column: 'name' });
  assert.equal(getInitializationPreparationStatus(source).code, 'MASTER_DATA_EXPORT_INCOMPLETE');
  source.snapshot.schema.missingRequiredColumns.pop();
  source.snapshot.schema.relationshipValidation = { allResolved: false, unresolvedCount: 1 };
  assert.equal(getInitializationPreparationStatus(source).code, 'MASTER_DATA_EXPORT_INCOMPLETE');
});

test('initialization manifest rejects TEST_ONLY even when embedded in a JSON master-data field', () => {
  const source = sourceExport();
  source.snapshot.masterData.formulas.push({ id: 9, code: 'F-1', notes: { tag: 'TEST_ONLY' } });
  assert.throws(() => buildMasterDataInitializationManifest(source), (error) => error.code === 'MASTER_DATA_TEST_ONLY_PRESENT');
});

test('source foreign keys are remapped to destination IDs and source primary keys are never inserted', () => {
  const idMaps = new Map([
    ['material_families', new Map([['10', 310]])],
    ['material_codes', new Map([['20', 320]])],
  ]);
  const foreignKeys = [
    { source_table: 'materials', source_column: 'family_id', target_table: 'material_families', target_column: 'id' },
    { source_table: 'materials', source_column: 'material_code_id', target_table: 'material_codes', target_column: 'id' },
  ];

  const row = remapMasterDataRow('materials', { id: 100, uuid: 'stable-identity', family_id: 10, material_code_id: 20 }, idMaps, foreignKeys);
  assert.equal(row.sourceId, 100);
  assert.deepEqual(row.values, { uuid: 'stable-identity', family_id: 310, material_code_id: 320 });
  assert.equal(Object.hasOwn(row.values, 'id'), false);
  assert.throws(() => remapMasterDataRow('materials', { id: 100, family_id: 11 }, idMaps, foreignKeys), (error) => error.code === 'MASTER_DATA_REFERENCE_REMAP_MISSING');
});

test('array ID relations defer until destination extruders and BOMs have mapped IDs', () => {
  const row = remapMasterDataRow('formulas', { id: 4, code: 'F-4', allowed_extruders: [10, 11] }, new Map(), []);
  assert.deepEqual(row.values, { code: 'F-4' });
  assert.deepEqual(row.deferredReferences, [{ table: 'formulas', field: 'allowed_extruders', targetTable: 'extruders', sourceIds: [10, 11] }]);
  const idMaps = new Map([['extruders', new Map([['10', 410], ['11', 411]])]]);
  assert.deepEqual(remapDeferredArrayReference(row.deferredReferences[0], idMaps), [410, 411]);
  assert.throws(() => remapDeferredArrayReference(row.deferredReferences[0], new Map()), (error) => error.code === 'MASTER_DATA_REFERENCE_REMAP_MISSING');
});

test('source-to-destination mapping rejects duplicate source IDs and non-generated target IDs', () => {
  const maps = new Map([['materials', new Map()]]);
  recordMasterDataIdMapping(maps, 'materials', 1, 9001);
  assert.throws(() => recordMasterDataIdMapping(maps, 'materials', 1, 9002), (error) => error.code === 'MASTER_DATA_SOURCE_ID_DUPLICATE');
  assert.throws(() => recordMasterDataIdMapping(maps, 'materials', 2, 'M-2'), /entero positivo/);
  assert.equal(SAFE_TABLES.materials.includes('uuid'), true);
});
