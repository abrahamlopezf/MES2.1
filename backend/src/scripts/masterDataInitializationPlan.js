'use strict';

const { SAFE_TABLES, OPERATION_TABLES, hasTestOnlyMarker } = require('./exportMasterDataReadOnly');

const IMPORT_ORDER = Object.freeze([
  'areas', 'subareas', 'permissions',
  'material_families', 'material_codes', 'material_brands', 'material_types', 'material_units',
  'material_locations', 'operational_areas', 'rankings', 'tags', 'suppliers',
  'materials', 'material_tags', 'extruders', 'formulas', 'process_formulas', 'production_boms', 'pti_products',
  'formula_ingredients', 'process_formula_items', 'production_bom_items', 'extrusoras_formulas', 'looms',
  'globo_specifications', 'globo_specification_materials', 'laminado_specifications',
  'laminado_specification_materials', 'tipos_baja', 'roles',
]);

const APPROVED_PENDING_SOURCE_COLUMNS = Object.freeze([
  'pti_products.empty_spool_weight_kg',
  'pti_products.unit_weight_includes_spool_tare',
]);

const DEFERRED_ARRAY_REFERENCES = Object.freeze([
  { table: 'formulas', field: 'allowed_extruders', targetTable: 'extruders' },
  { table: 'formulas', field: 'restricted_extruders', targetTable: 'extruders' },
  { table: 'formula_ingredients', field: 'restricted_machine_ids', targetTable: 'extruders' },
  { table: 'looms', field: 'supported_bom_ids', targetTable: 'production_boms' },
]);

const getMap = (idMaps, table) => idMaps instanceof Map ? idMaps.get(table) : idMaps?.[table];
const getTargetId = (idMap, sourceId) => idMap instanceof Map ? idMap.get(String(sourceId)) : idMap?.[String(sourceId)];

function buildMasterDataInitializationManifest(exportDocument) {
  const snapshot = exportDocument?.snapshot;
  const schema = snapshot?.schema;
  const missingColumns = (schema?.missingRequiredColumns || [])
    .map(({ table, column }) => `${table}.${column}`)
    .sort();
  const approvedPendingColumns = [...APPROVED_PENDING_SOURCE_COLUMNS].sort();
  const onlyApprovedColumnsPending = missingColumns.length === approvedPendingColumns.length &&
    missingColumns.every((column, index) => column === approvedPendingColumns[index]);
  const catalogTablesComplete = schema && Array.isArray(schema.requiredCatalogTables) &&
    Array.isArray(schema.presentCatalogTables) && schema.requiredCatalogTables.every((table) => schema.presentCatalogTables.includes(table)) &&
    (schema.missingCatalogTables || []).length === 0 && (schema.missingRequiredTables || []).length === 0;
  const relationshipsComplete = schema?.relationshipValidation?.allResolved === true &&
    Number(schema.relationshipValidation.unresolvedCount || 0) === 0;
  if (!snapshot || !schema || !catalogTablesComplete || !relationshipsComplete ||
      ((exportDocument.exportComplete !== true || schema.exportComplete !== true) && !onlyApprovedColumnsPending)) {
    throw Object.assign(new Error('Exportación incompleta: no se prepara una inicialización.'), { code: 'MASTER_DATA_EXPORT_INCOMPLETE' });
  }
  if (!['local', 'uat'].includes(String(exportDocument.sourceProfile || '').trim().toLowerCase())) {
    throw Object.assign(new Error('La fuente debe ser Local o UAT; se excluyen QA y Producción.'), { code: 'MASTER_DATA_SOURCE_PROFILE_REJECTED' });
  }
  const masterData = snapshot.masterData || {};
  for (const table of IMPORT_ORDER) {
    if (!Array.isArray(masterData[table])) {
      throw Object.assign(new Error(`Falta la fuente Master Data requerida: ${table}.`), { code: 'MASTER_DATA_SOURCE_TABLE_MISSING', table });
    }
    if (masterData[table].some(hasTestOnlyMarker)) {
      throw Object.assign(new Error(`La fuente ${table} todavía contiene valores TEST_ONLY.`), { code: 'MASTER_DATA_TEST_ONLY_PRESENT', table });
    }
  }

  const importTables = new Set(IMPORT_ORDER);
  const relationshipMappings = (schema.foreignKeys || [])
    .filter((relation) => importTables.has(relation.source_table) && importTables.has(relation.target_table))
    .map((relation) => ({
      table: relation.source_table,
      field: relation.source_column,
      referencedTable: relation.target_table,
      referencedField: relation.target_column,
      resolution: 'target-id-by-source-row-id-map',
    }));

  return {
    version: 1,
    sourceProfile: exportDocument.sourceProfile,
    targetPolicy: 'clean-production-target-only',
    sourceNumericIds: 'mapping-keys-only-never-inserted',
    targetNumericIds: 'generated-by-destination-and-recorded-per-source-row',
    accountPolicy: 'users-are-not-imported; approved accounts are provisioned separately',
    rolePermissionPolicy: 'source assignments are not imported; approved versioned grants are applied from migrations only',
    operationPolicy: 'no operation rows, balances, QR, racks, or accounts are imported; verify the destination is empty immediately before any authorized apply',
    sourceOperationCountsAreEvidenceOnly: true,
    sourceExportCompletePreserved: exportDocument.exportComplete === true,
    pendingConfiguration: onlyApprovedColumnsPending ? approvedPendingColumns : [],
    pendingConfigurationPolicy: 'missing tare values remain null and pending client authorization; operations requiring them stay disabled',
    importOrder: IMPORT_ORDER,
    deferredArrayReferences: DEFERRED_ARRAY_REFERENCES,
    relationshipMappings,
    tableRowCounts: Object.fromEntries(IMPORT_ORDER.map((table) => [table, masterData[table].length])),
    rolePermissionAssignmentsImported: 0,
    operationTablesChecked: OPERATION_TABLES,
  };
}

function getInitializationPreparationStatus(exportDocument) {
  try {
    const manifest = buildMasterDataInitializationManifest(exportDocument);
    return {
      status: manifest.pendingConfiguration?.length
        ? 'READY_FOR_OWNER_APPROVAL_WITH_PENDING_CONFIGURATION'
        : 'READY_FOR_OWNER_APPROVAL',
      manifest,
    };
  } catch (error) {
    return {
      status: 'BLOCKED',
      code: error.code || 'MASTER_DATA_INITIALIZATION_BLOCKED',
      reason: error.message,
      table: error.table || null,
    };
  }
}

function remapMasterDataRow(table, sourceRow, idMaps, foreignKeys = []) {
  if (!Object.hasOwn(SAFE_TABLES, table) || table === 'users' || table === 'role_permissions') {
    throw Object.assign(new Error(`La tabla ${table} no puede cargarse como Master Data.`), { code: 'MASTER_DATA_TABLE_NOT_IMPORTABLE', table });
  }
  const values = { ...sourceRow };
  const sourceId = values.id ?? null;
  delete values.id;
  const resolvedReferences = [];

  for (const relation of foreignKeys) {
    if (relation.source_table !== table || !Object.hasOwn(values, relation.source_column)) continue;
    const sourceReferenceId = values[relation.source_column];
    if (sourceReferenceId == null) continue;
    const targetId = getTargetId(getMap(idMaps, relation.target_table), sourceReferenceId);
    if (targetId == null) {
      throw Object.assign(new Error(`No existe el remapeo destino de ${relation.target_table}.${sourceReferenceId}.`), {
        code: 'MASTER_DATA_REFERENCE_REMAP_MISSING', table, field: relation.source_column, targetTable: relation.target_table,
      });
    }
    values[relation.source_column] = targetId;
    resolvedReferences.push({ field: relation.source_column, targetTable: relation.target_table, targetId });
  }

  const deferredReferences = DEFERRED_ARRAY_REFERENCES.filter((item) => item.table === table && Array.isArray(values[item.field]))
    .map((item) => ({ ...item, sourceIds: values[item.field] }));
  for (const item of deferredReferences) delete values[item.field];

  return { sourceId, values, resolvedReferences, deferredReferences };
}

function remapDeferredArrayReference(reference, idMaps) {
  const targetIds = getMap(idMaps, reference.targetTable);
  if (!Array.isArray(reference.sourceIds)) return [];
  return reference.sourceIds.map((sourceId) => {
    const targetId = getTargetId(targetIds, sourceId);
    if (targetId == null) {
      throw Object.assign(new Error(`No existe el remapeo destino de ${reference.targetTable}.${sourceId}.`), {
        code: 'MASTER_DATA_REFERENCE_REMAP_MISSING', table: reference.table, field: reference.field, targetTable: reference.targetTable,
      });
    }
    return targetId;
  });
}

function recordMasterDataIdMapping(idMaps, table, sourceId, targetId) {
  const idMap = getMap(idMaps, table);
  if (!idMap || typeof idMap.set !== 'function') throw new TypeError(`Falta el mapa de IDs destino para ${table}.`);
  const key = String(sourceId);
  if (idMap.has(key)) throw Object.assign(new Error(`El ID fuente ${table}.${key} ya fue remapeado.`), { code: 'MASTER_DATA_SOURCE_ID_DUPLICATE' });
  if (!Number.isInteger(Number(targetId)) || Number(targetId) <= 0) throw new TypeError('El ID destino debe ser un entero positivo generado por la base destino.');
  idMap.set(key, Number(targetId));
}

module.exports = {
  IMPORT_ORDER,
  APPROVED_PENDING_SOURCE_COLUMNS,
  DEFERRED_ARRAY_REFERENCES,
  buildMasterDataInitializationManifest,
  getInitializationPreparationStatus,
  remapMasterDataRow,
  remapDeferredArrayReference,
  recordMasterDataIdMapping,
};
