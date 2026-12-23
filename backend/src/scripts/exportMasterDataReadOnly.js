'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { Transaction, QueryTypes } = require('sequelize');

const SAFE_TABLES = Object.freeze({
  areas: ['id', 'code', 'name', 'description', 'is_active'],
  subareas: ['id', 'area_id', 'nomenclature', 'name', 'is_active'],
  roles: ['id', 'name', 'code', 'description', 'is_system', 'is_active', 'area_id', 'subarea_id', 'level'],
  permissions: ['id', 'name', 'code', 'module', 'description'],
  role_permissions: ['role_id', 'permission_id'],
  users: ['id', 'first_name', 'last_name', 'username', 'role_id', 'is_active', 'must_change_password'],
  material_families: ['id', 'uuid', 'code', 'name', 'description', 'is_active', 'deleted_at'],
  material_codes: ['id', 'uuid', 'code', 'name', 'description', 'is_active', 'deleted_at'],
  material_brands: ['id', 'uuid', 'code', 'name', 'description', 'is_active', 'deleted_at'],
  material_types: ['id', 'uuid', 'code', 'name', 'description', 'is_active', 'deleted_at'],
  material_units: ['id', 'code', 'name', 'is_active'],
  material_locations: ['id', 'uuid', 'code', 'name', 'description', 'area_id', 'is_active', 'deleted_at'],
  operational_areas: ['id', 'code', 'name', 'description', 'is_active'],
  rankings: ['id', 'name', 'nomenclature', 'description', 'is_active'],
  tags: ['id', 'uuid', 'name', 'description', 'color', 'is_active', 'deleted_at'],
  material_tags: ['id', 'material_id', 'tag_id'],
  suppliers: ['id', 'uuid', 'code', 'name', 'commercial_name', 'category', 'description', 'is_active', 'deleted_at'],
  materials: [
    'id', 'uuid', 'family_id', 'material_code_id', 'internal_consecutive', 'internal_code', 'name', 'description',
    'brand_id', 'type_id', 'ranking_id', 'base_unit_id', 'stock_unit_id', 'default_location_id',
    'traceability_level', 'minimum_stock', 'maximum_stock', 'reorder_point', 'status', 'is_active', 'deleted_at',
  ],
  formulas: ['id', 'code', 'name', 'description', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg', 'allowed_extruders', 'extruder_assignment_mode', 'restricted_extruders', 'is_active'],
  formula_ingredients: ['id', 'formula_id', 'material_id', 'equivalence_tag_id', 'quantity', 'percentage', 'unit', 'is_restricted_on_machine_4', 'restricted_machine_ids'],
  process_formulas: ['id', 'code', 'name', 'description', 'target_area_id', 'target_intermediate_material_id', 'version', 'status', 'is_active'],
  process_formula_items: ['id', 'formula_id', 'material_id', 'material_role', 'calculation_type', 'quantity', 'percentage', 'unit', 'tolerance_min', 'tolerance_max', 'sort_order', 'is_required'],
  production_boms: [
    'id', 'code', 'name', 'subarea_id', 'product_kind', 'output_color', 'output_width_value', 'output_width_unit',
    'output_denier', 'tensile_strength_lb', 'units_per_pallet', 'packaging_type', 'output_weight_kg', 'is_provisional',
    'description', 'target_width_cm', 'target_weight_g_per_m', 'weight_conversion_width_m', 'weight_conversion_factor',
    'warp_density', 'weft_density', 'output_product_name', 'expected_output_quantity', 'expected_output_unit',
    'standard_output_meters', 'default_route', 'allowed_routes', 'ounces_yd2', 'fabric_type', 'tape_color',
    'tape_denier', 'tape_width_mm', 'weft_denier', 'warp_denier', 'cost_transformation_index',
    'general_considerations', 'is_active',
  ],
  production_bom_items: [
    'id', 'bom_id', 'role', 'pti_product_id', 'material_id', 'ratio_percentage', 'consumption_g_per_m',
    'consumption_per_meter', 'consumption_per_meter_unit', 'required_quantity', 'required_unit', 'notes',
  ],
  extruders: ['id', 'code', 'machine_number', 'telares_subarea_code', 'name', 'type', 'status', 'is_active', 'is_dynamic_member', 'notes'],
  extrusoras_formulas: ['id', 'extruder_id', 'formula_id', 'is_allowed', 'notes'],
  looms: [
    'id', 'name', 'code', 'model', 'type', 'rpm', 'loom_number', 'creel_capacity_spools', 'subarea_id',
    'specifications', 'supported_pti_types', 'supported_bom_ids', 'is_active', 'status',
  ],
  pti_products: [
    'id', 'code', 'name', 'specifications', 'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code',
    'tape_type', 'color', 'denier', 'tape_count', 'tape_count_tolerance', 'tape_width_mm', 'unit_weight_kg',
    'empty_spool_weight_kg', 'unit_weight_includes_spool_tare', 'formula_id', 'material_id', 'is_active',
  ],
  globo_specifications: [
    'id', 'code', 'output_pti_code', 'configuration_status', 'name', 'description', 'process_type', 'target_width_cm',
    'target_grammage_g_per_m', 'output_product_name', 'expected_output_quantity', 'expected_output_unit',
    'standard_output_meters', 'standard_waste_percentage', 'loom_roll_requirements', 'is_active',
  ],
  globo_specification_materials: ['id', 'globo_spec_id', 'material_id', 'quantity', 'unit', 'notes'],
  laminado_specifications: [
    'id', 'code', 'output_pti_code', 'configuration_status', 'is_catalog_master', 'name', 'description', 'lamination_type',
    'target_width_cm', 'coating_grammage_g_per_m2', 'output_product_name', 'expected_output_quantity', 'expected_output_unit',
    'standard_output_meters', 'standard_waste_percentage', 'loom_roll_requirements', 'is_active',
  ],
  laminado_specification_materials: ['id', 'laminado_spec_id', 'material_id', 'quantity', 'unit', 'notes'],
  tipos_baja: ['id', 'name', 'description', 'is_active'],
});

const EXPECTED_OPERATION_TABLES = [
  'inventories', 'inventory_movements', 'lotes', 'consumption_orders', 'consumption_order_items',
  'material_consumptions', 'material_consumption_items', 'process_preparations', 'process_preparation_inputs',
  'extrusion_production_entries', 'extrusion_shift_sessions', 'extrusion_shift_closures', 'extruder_queues',
  'process_runs', 'loom_runs', 'loom_pti_wip_items', 'loom_backflush_consumptions',
  'traceability_events', 'traceability_movements', 'traceability_links', 'traceable_items', 'waste_requests',
  'qr_batches', 'qr_codes', 'qr_identity_requests', 'qr_identity_request_items', 'qr_area_assignments',
  'notifications', 'password_resets', 'audit_logs', 'wip_inventories', 'extrusion_scrap_logs', 'extrusion_transitions',
  'extrusion_scrap_adjustments', 'extrusion_production_adjustments', 'extrusion_shift_mixture_handoffs',
  'silo_receipt_lots', 'telares_scrap_logs', 'viajero_rolls', 'viajero_roll_operator_segments', 'viajero_routing_logs',
  'corte_laminado_orders', 'corte_laminado_order_items', 'area_process_scrap_logs', 'telares_scrap_observations',
];
const OPERATION_TABLES = Object.freeze([...EXPECTED_OPERATION_TABLES, 'pti_racks']);
const OUT_OF_SCOPE_MODEL_TABLES = Object.freeze([
  { table: 'warehouses', classification: 'model_only_unmigrated', evidence: 'Modelo presente; sin migración versionada ni ruta montada en backend/src/routes/index.js.' },
  { table: 'storage_locations', classification: 'model_only_unmigrated', evidence: 'Modelo presente; sin migración versionada ni ruta montada en backend/src/routes/index.js.' },
  { table: 'storage_location_types', classification: 'model_only_unmigrated', evidence: 'Modelo presente; sin migración versionada ni ruta montada en backend/src/routes/index.js.' },
  { table: 'storage_location_statuses', classification: 'model_only_unmigrated', evidence: 'Modelo presente; sin migración versionada ni ruta montada en backend/src/routes/index.js.' },
]);
const RETIRED_OR_ALTERNATE_TABLES = Object.freeze([
  { table: 'material_categories', classification: 'retired', evidence: 'La cadena de migraciones vigente elimina esta tabla.' },
  { table: 'material_subcategories', classification: 'retired', evidence: 'La cadena de migraciones vigente elimina esta tabla.' },
  { table: 'shifts', classification: 'alternate_representation_not_exported', evidence: 'La política de turnos se persiste bajo system_settings; no existe tabla shifts. No se concede lectura general de system_settings.value.' },
  { table: 'globo_runs', classification: 'not_deployed', evidence: 'El código no define esta tabla; las corridas de proceso usan process_runs.' },
  { table: 'laminado_runs', classification: 'not_deployed', evidence: 'El código no define esta tabla; las corridas de proceso usan process_runs.' },
]);
const KNOWN_SCHEMA_DIFFERENCES = Object.freeze({
  renamedColumns: [],
  contractMismatches: [
    { staleExpectation: 'subareas.code', physicalCanonical: 'subareas.nomenclature', evidence: 'Modelo/migración vigente y decisión aprobada del propietario. No se afirma equivalencia histórica ni se transforma dato.' },
    { staleExpectation: 'production_bom_items.production_bom_id', physicalCanonical: 'production_bom_items.bom_id', evidence: 'Modelo y migración vigente; el exportador consulta bom_id sin renombrar datos.' },
  ],
  notPersisted: [
    'tags.code', 'production_boms.product_material_id', 'production_boms.status',
    'production_bom_items.quantity', 'production_bom_items.unit', 'production_bom_items.sort_order',
    'extruders.description', 'looms.area_id', 'materials.location_id',
  ],
  virtual: [
    { field: 'pti_products.net_unit_weight_kg', evidence: 'DataTypes.VIRTUAL calculado por el getter del modelo; no es columna PostgreSQL.' },
  ],
  versionedPersistedColumns: [
    { field: 'pti_products.empty_spool_weight_kg', migration: '20261210120000-add-pti-weight-profile-and-floor-wip.js', source: 'No existía en el esquema UAT consultado; no completar desde defaults ni fixtures.' },
    { field: 'pti_products.unit_weight_includes_spool_tare', migration: '20261210120000-add-pti-weight-profile-and-floor-wip.js', source: 'No existía en el esquema UAT consultado; no inferir desde unit_weight_kg.' },
  ],
});
const UAT_EXPORT_TARGET = Object.freeze({
  appEnv: 'uat', host: 'ep-icy-shadow-avk05pd7.c-11.us-east-1.aws.neon.tech', port: 5432,
  database: 'neondb', username: 'traceflow_uat_reader', tlsMode: 'verify-full',
});
const TEST_ONLY_PATTERN = /TEST_ONLY/i;
const SYNTHETIC_ACCOUNT_PATTERN = /(?:^|[^a-z0-9])(?:qa|test|fixture|demo|synthetic)(?:[^a-z0-9]|$)|^(?:qa|test|fixture|demo|synthetic)[_-]/i;

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') result.output = argv[++i];
    else if (argv[i] === '--help') result.help = true;
    else throw new Error(`Argumento no reconocido: ${argv[i]}`);
  }
  return result;
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function buildCatalogSelectSql(table, columns) {
  const selected = columns.map(quoteIdentifier).join(', ');
  return `SELECT ${selected} FROM ${quoteIdentifier('public')}.${quoteIdentifier(table)}${columns.includes('id') ? ` ORDER BY ${quoteIdentifier('id')}` : ''}`;
}

function buildOperationCountSql(table, primaryKeyColumn) {
  return `SELECT COUNT(${quoteIdentifier(primaryKeyColumn)})::bigint AS row_count FROM ${quoteIdentifier('public')}.${quoteIdentifier(table)}`;
}

function hasTestOnlyMarker(row) {
  const containsMarker = (value) => {
    if (typeof value === 'string') return TEST_ONLY_PATTERN.test(value);
    if (Array.isArray(value)) return value.some(containsMarker);
    if (value && typeof value === 'object') return Object.values(value).some(containsMarker);
    return false;
  };
  return containsMarker(row);
}

function filterExcludedRoleReferences(catalog) {
  const roleIds = new Set((catalog.roles || []).map((role) => String(role.id)));
  return { ...catalog, role_permissions: (catalog.role_permissions || []).filter((row) => roleIds.has(String(row.role_id))) };
}

function isSyntheticAccount(row) {
  return SYNTHETIC_ACCOUNT_PATTERN.test(`${row?.username || ''} ${row?.first_name || ''} ${row?.last_name || ''}`);
}

function getAccountInventory(users, roles, areas, subareas, permissions, rolePermissions) {
  const rolesById = new Map(roles.map((row) => [String(row.id), row]));
  const areasById = new Map(areas.map((row) => [String(row.id), row]));
  const subareasById = new Map(subareas.map((row) => [String(row.id), row]));
  const permissionsById = new Map(permissions.map((row) => [String(row.id), row]));
  const permissionsByRole = new Map();
  for (const relation of rolePermissions) {
    const permission = permissionsById.get(String(relation.permission_id));
    if (!permission) continue;
    const assigned = permissionsByRole.get(String(relation.role_id)) || [];
    assigned.push({ id: permission.id, code: permission.code, name: permission.name, module: permission.module });
    permissionsByRole.set(String(relation.role_id), assigned);
  }

  const excludedSynthetic = users.filter(isSyntheticAccount).length;
  const accounts = users.filter((user) => !isSyntheticAccount(user)).map((user) => {
    const role = rolesById.get(String(user.role_id)) || null;
    const area = role?.area_id == null ? null : areasById.get(String(role.area_id)) || null;
    const subarea = role?.subarea_id == null ? null : subareasById.get(String(role.subarea_id)) || null;
    return {
      id: user.id,
      username: user.username,
      name: [user.first_name, user.last_name].filter(Boolean).join(' '),
      area: area ? { id: area.id, code: area.code, name: area.name } : null,
      subarea: subarea ? { id: subarea.id, nomenclature: subarea.nomenclature, name: subarea.name } : null,
      role: role ? { id: role.id, code: role.code, name: role.name, is_active: role.is_active } : null,
      status: user.is_active ? 'ACTIVE' : 'INACTIVE',
      must_change_password: Boolean(user.must_change_password),
      account_type: 'REQUIRES_OWNER_AUTHORIZATION',
      permissions: role ? (permissionsByRole.get(String(role.id)) || []) : [],
    };
  });

  return { accounts, excludedSynthetic, permissionsByRole: Object.fromEntries(permissionsByRole) };
}

function summarizeOperationCounts(operationTables, countByTable, publicTableNames, missingPrimaryKeyTables = []) {
  const operationCounts = operationTables.filter((table) => publicTableNames.includes(table) && Object.hasOwn(countByTable, table))
    .map((table) => ({ table, rows: countByTable[table] }));
  const expectedMissing = operationTables.filter((table) => !publicTableNames.includes(table));
  const applicationTables = publicTableNames.filter((name) => !['SequelizeMeta'].includes(name));
  const zeroOperationsVerified = applicationTables.length > 0 && expectedMissing.length === 0
    && missingPrimaryKeyTables.length === 0 && operationCounts.length === operationTables.length
    && operationCounts.every((entry) => Number(entry.rows) === 0);
  return {
    operationCounts,
    expectedOperationTablesMissing: expectedMissing,
    operationTablesMissingPrimaryKey: missingPrimaryKeyTables,
    zeroOperationsVerified,
  };
}

function getRequiredSchemaGaps(tableNames, availableColumns) {
  const requiredTables = Object.keys(SAFE_TABLES);
  const missingTables = requiredTables.filter((table) => !tableNames.includes(table)).sort();
  const missingColumns = [];
  for (const [table, columns] of Object.entries(SAFE_TABLES)) {
    if (!tableNames.includes(table)) continue;
    const available = availableColumns.get(table) || new Set();
    for (const column of columns) if (!available.has(column)) missingColumns.push({ table, column });
  }
  return { missingTables, missingColumns };
}

function buildUatConnectionProfile(rawEnv = process.env) {
  const host = String(rawEnv.TRACEFLOW_UAT_EXPORT_HOST || '').trim().toLowerCase();
  const port = Number(rawEnv.TRACEFLOW_UAT_EXPORT_PORT);
  const database = String(rawEnv.TRACEFLOW_UAT_EXPORT_DATABASE || '').trim();
  const username = String(rawEnv.TRACEFLOW_UAT_EXPORT_USERNAME || '').trim();
  const password = rawEnv.TRACEFLOW_UAT_EXPORT_PASSWORD;
  const tlsMode = String(rawEnv.PGSSLMODE || '').trim().toLowerCase();
  if (rawEnv.APP_ENV !== 'uat') throw new Error('El perfil directo solo permite APP_ENV=uat.');
  if (host !== UAT_EXPORT_TARGET.host || host.includes('-pooler.')) throw new Error('Hostname UAT directo no autorizado.');
  if (port !== UAT_EXPORT_TARGET.port || database !== UAT_EXPORT_TARGET.database || username !== UAT_EXPORT_TARGET.username) {
    throw new Error('Los parámetros de destino UAT no coinciden con el endpoint, base y rol autorizados.');
  }
  if (typeof password !== 'string' || password.length < 32) throw new Error('Falta la contraseña temporal segura del lector UAT.');
  if (tlsMode !== 'verify-full') throw new Error('La conexión UAT requiere PGSSLMODE=verify-full.');
  return {
    host, port, database, username, password,
    sequelizeOptions: {
      dialect: 'postgres', logging: false, timezone: 'America/Mexico_City',
      dialectOptions: { ssl: { require: true, rejectUnauthorized: true, servername: host } },
      pool: { max: 1, min: 0, acquire: 30000, idle: 5000 },
      define: { schema: 'public', timestamps: true, underscored: true, freezeTableName: true },
    },
  };
}

function validateCatalogRelationships(catalog) {
  const links = [
    ['users', 'role_id', 'roles'], ['roles', 'area_id', 'areas'], ['roles', 'subarea_id', 'subareas'],
    ['role_permissions', 'role_id', 'roles'], ['role_permissions', 'permission_id', 'permissions'],
    ['material_tags', 'material_id', 'materials'], ['material_tags', 'tag_id', 'tags'],
    ['materials', 'family_id', 'material_families'], ['materials', 'material_code_id', 'material_codes'],
    ['materials', 'brand_id', 'material_brands'], ['materials', 'type_id', 'material_types'],
    ['materials', 'ranking_id', 'rankings'], ['materials', 'base_unit_id', 'material_units'],
    ['materials', 'stock_unit_id', 'material_units'], ['materials', 'default_location_id', 'material_locations'],
    ['formula_ingredients', 'formula_id', 'formulas'], ['formula_ingredients', 'material_id', 'materials'],
    ['formula_ingredients', 'equivalence_tag_id', 'tags'],
    ['process_formula_items', 'formula_id', 'process_formulas'], ['process_formula_items', 'material_id', 'materials'],
    ['production_boms', 'subarea_id', 'subareas'], ['production_bom_items', 'bom_id', 'production_boms'],
    ['production_bom_items', 'pti_product_id', 'pti_products'], ['production_bom_items', 'material_id', 'materials'],
    ['extrusoras_formulas', 'extruder_id', 'extruders'], ['extrusoras_formulas', 'formula_id', 'formulas'],
    ['looms', 'subarea_id', 'subareas'], ['pti_products', 'formula_id', 'formulas'],
    ['pti_products', 'material_id', 'materials'],
    ['globo_specification_materials', 'globo_spec_id', 'globo_specifications'],
    ['globo_specification_materials', 'material_id', 'materials'],
    ['laminado_specification_materials', 'laminado_spec_id', 'laminado_specifications'],
    ['laminado_specification_materials', 'material_id', 'materials'],
  ];
  const ids = new Map(Object.entries(catalog).map(([table, rows]) => [table, new Set((rows || []).map((row) => String(row.id)))]));
  const unresolved = [];
  for (const [sourceTable, column, targetTable] of links) {
    for (const [index, row] of (catalog[sourceTable] || []).entries()) {
      if (!Object.hasOwn(row, column) || row[column] == null || row[column] === '') continue;
      if (!ids.has(targetTable) || !ids.get(targetTable).has(String(row[column]))) {
        unresolved.push({ sourceTable, rowId: row.id ?? index, column, targetTable, targetId: row[column] });
      }
    }
  }
  return {
    checkedRelationships: links.length,
    relationships: links.map(([sourceTable, sourceColumn, targetTable]) => ({ sourceTable, sourceColumn, targetTable, targetColumn: 'id' })),
    unresolvedCount: unresolved.length,
    unresolved: unresolved.slice(0, 100),
    allResolved: unresolved.length === 0,
  };
}

function outputLocation(rawPath, appEnv, repoRoot) {
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA es obligatorio para exportar datos industriales de forma privada.');
  const privateRoot = path.resolve(process.env.LOCALAPPDATA, 'TraceFlow');
  const candidate = path.resolve(rawPath || path.join(privateRoot, 'catalog-resolution-20261210', `master-data-export-${appEnv}-${Date.now()}.json`));
  const relative = path.relative(privateRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('La exportación debe permanecer bajo LOCALAPPDATA\\TraceFlow.');
  const repoRelative = path.relative(repoRoot, candidate);
  if (!repoRelative.startsWith('..') && !path.isAbsolute(repoRelative)) throw new Error('La exportación no puede guardarse dentro del repositorio.');
  if (path.extname(candidate).toLowerCase() !== '.json') throw new Error('El archivo de salida debe ser JSON.');
  return candidate;
}

async function readTable(sequelize, transaction, availableColumns, table, allowedColumns) {
  if (!availableColumns.has(table)) return { rows: [], present: false, excludedTestOnly: 0 };
  const available = availableColumns.get(table);
  const selected = allowedColumns.filter((column) => available.has(column));
  if (!selected.length) return { rows: [], present: true, excludedTestOnly: 0 };
  const sql = buildCatalogSelectSql(table, selected);
  const rows = await sequelize.query(sql, { transaction, type: QueryTypes.SELECT });
  const visible = rows.filter((row) => !hasTestOnlyMarker(row));
  return { rows: visible, present: true, excludedTestOnly: rows.length - visible.length };
}

async function collectSnapshot(sequelize, transaction) {
  const metadata = await sequelize.query(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
     WHERE c.table_schema = 'public'
     ORDER BY c.table_name, c.ordinal_position`,
    { transaction, type: QueryTypes.SELECT },
  );
  const foreignKeys = await sequelize.query(
    `SELECT source.relname AS source_table, source_column.attname AS source_column,
            target.relname AS target_table, target_column.attname AS target_column
       FROM pg_catalog.pg_constraint constraint_row
       JOIN pg_catalog.pg_class source ON source.oid = constraint_row.conrelid
       JOIN pg_catalog.pg_namespace source_schema ON source_schema.oid = source.relnamespace
       JOIN pg_catalog.pg_class target ON target.oid = constraint_row.confrelid
       CROSS JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY AS source_key(attnum, position)
       CROSS JOIN LATERAL unnest(constraint_row.confkey) WITH ORDINALITY AS target_key(attnum, position)
       JOIN pg_catalog.pg_attribute source_column
         ON source_column.attrelid = source.oid AND source_column.attnum = source_key.attnum
       JOIN pg_catalog.pg_attribute target_column
         ON target_column.attrelid = target.oid AND target_column.attnum = target_key.attnum
        AND target_key.position = source_key.position
      WHERE constraint_row.contype = 'f' AND source_schema.nspname = 'public'
      ORDER BY source.relname, source_key.position`,
    { transaction, type: QueryTypes.SELECT },
  );
  const primaryKeys = await sequelize.query(
    `SELECT relation.relname AS table_name, attribute.attname AS column_name
       FROM pg_catalog.pg_constraint constraint_row
       JOIN pg_catalog.pg_class relation ON relation.oid = constraint_row.conrelid
       JOIN pg_catalog.pg_namespace relation_schema ON relation_schema.oid = relation.relnamespace
       CROSS JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY AS key_column(attnum, position)
       JOIN pg_catalog.pg_attribute attribute
         ON attribute.attrelid = relation.oid AND attribute.attnum = key_column.attnum
      WHERE constraint_row.contype = 'p' AND relation_schema.nspname = 'public'
      ORDER BY relation.relname, key_column.position`,
    { transaction, type: QueryTypes.SELECT },
  );
  const availableColumns = new Map();
  for (const item of metadata) {
    const columns = availableColumns.get(item.table_name) || new Set();
    columns.add(item.column_name);
    availableColumns.set(item.table_name, columns);
  }
  const primaryKeyByTable = new Map();
  for (const item of primaryKeys) {
    const columns = primaryKeyByTable.get(item.table_name) || [];
    columns.push(item.column_name);
    primaryKeyByTable.set(item.table_name, columns);
  }

  const catalog = {};
  const excludedTestOnly = {};
  for (const [table, columns] of Object.entries(SAFE_TABLES)) {
    const result = await readTable(sequelize, transaction, availableColumns, table, columns);
    catalog[table] = result.rows;
    if (result.excludedTestOnly) excludedTestOnly[table] = result.excludedTestOnly;
  }
  catalog.role_permissions = filterExcludedRoleReferences(catalog).role_permissions;

  const baseTables = await sequelize.query(
    `SELECT relation.relname AS table_name
       FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace relation_schema ON relation_schema.oid = relation.relnamespace
      WHERE relation_schema.nspname = 'public' AND relation.relkind IN ('r', 'p')
      ORDER BY relation.relname`,
    { transaction, type: QueryTypes.SELECT },
  );
  const tableNames = baseTables.map(({ table_name }) => table_name);
  const countByTable = {};
  const missingOperationPrimaryKeys = [];
  for (const table of OPERATION_TABLES) {
    if (!tableNames.includes(table)) continue;
    const primaryKeyColumn = primaryKeyByTable.get(table)?.[0];
    if (!primaryKeyColumn) {
      missingOperationPrimaryKeys.push(table);
      continue;
    }
    const rows = await sequelize.query(
      buildOperationCountSql(table, primaryKeyColumn),
      { transaction, type: QueryTypes.SELECT },
    );
    countByTable[table] = String(rows[0]?.row_count ?? '0');
  }

  const ptiRackInventory = {
    present: availableColumns.has('pti_racks'),
    rackCount: countByTable.pti_racks ?? null,
    positiveBalanceCount: null,
    balancesInspected: false,
  };

  const accountInventory = getAccountInventory(
    catalog.users || [], catalog.roles || [], catalog.areas || [], catalog.subareas || [], catalog.permissions || [], catalog.role_permissions || [],
  );
  const schemaGaps = getRequiredSchemaGaps(tableNames, availableColumns);
  const operationSummary = summarizeOperationCounts(OPERATION_TABLES, countByTable, tableNames, missingOperationPrimaryKeys);
  if (ptiRackInventory.present && Number(ptiRackInventory.rackCount) > 0) operationSummary.zeroOperationsVerified = false;
  const relationshipValidation = validateCatalogRelationships(catalog);
  const exportComplete = schemaGaps.missingTables.length === 0 && schemaGaps.missingColumns.length === 0
    && relationshipValidation.allResolved;

  return {
    schema: {
      publicBaseTables: tableNames.length,
      requiredCatalogTables: Object.keys(SAFE_TABLES),
      requiredOperationTables: OPERATION_TABLES,
      presentCatalogTables: Object.keys(catalog).filter((table) => availableColumns.has(table)),
      missingCatalogTables: Object.keys(catalog).filter((table) => !availableColumns.has(table)),
      missingRequiredTables: schemaGaps.missingTables,
      missingRequiredColumns: schemaGaps.missingColumns,
      exportComplete,
      relationshipValidation,
      operationCoverage: {
        expectedTables: OPERATION_TABLES,
        missingTables: operationSummary.expectedOperationTablesMissing,
        missingPrimaryKeyTables: missingOperationPrimaryKeys,
        zeroOperationsVerified: operationSummary.zeroOperationsVerified,
        note: 'Las tablas operativas solo se cuentan; sus filas no se exportan y su presencia no determina la integridad del paquete maestro.' ,
      },
      foreignKeys,
      primaryKeys: Object.fromEntries(primaryKeyByTable),
    },
    accounts: accountInventory.accounts,
    accountSummary: {
      includedForOwnerReview: accountInventory.accounts.length,
      obviousSyntheticExcluded: accountInventory.excludedSynthetic,
      allIncludedAccountsRequireOwnerAuthorization: true,
    },
    masterData: Object.fromEntries(Object.entries(catalog).filter(([table]) => table !== 'users' && table !== 'role_permissions')),
    rolePermissionAssignments: catalog.role_permissions || [],
    rolePermissionsByRole: accountInventory.permissionsByRole,
    relationships: relationshipValidation.relationships,
    testOnlyExcludedByTable: excludedTestOnly,
    operationalCounts: { ...operationSummary, ptiRackInventory },
  };
}

async function verifyIdentityInTransaction(sequelize, transaction, expectedConfig, guards) {
  const [identity] = await sequelize.query(
    `SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS addr,
            inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
            r.rolsuper, r.rolcreatedb, r.rolcreaterole
       FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`,
    { transaction, type: QueryTypes.SELECT },
  );
  const readOnly = await sequelize.query('SHOW transaction_read_only', { transaction, type: QueryTypes.SELECT });
  const addr = String(identity?.addr || '').replace(/\/\d+$/, '');
  if (!identity || String(readOnly[0]?.transaction_read_only).toLowerCase() !== 'on') throw new Error('La transacción no confirma modo READ ONLY.');
  if (expectedConfig.isLocalOrTest) {
    if (!guards.isLocalHost(addr) || Number(identity.port) !== Number(expectedConfig.port) || identity.db !== expectedConfig.name || identity.usr !== expectedConfig.user) {
      throw new Error('Destino local rechazado: la identidad efectiva no coincide con APP_ENV, host, puerto, base y rol autorizados.');
    }
  } else if (expectedConfig.isDirectUatExport) {
    if (identity.db !== expectedConfig.name || identity.usr !== expectedConfig.user ||
        identity.owner === identity.usr || identity.rolsuper || identity.rolcreatedb || identity.rolcreaterole ||
        !net.isIP(addr) || addr === '127.0.0.1' || addr === '::1' || Number(identity.port) !== expectedConfig.port) {
      throw new Error('La identidad efectiva UAT no coincide con el destino directo autorizado.');
    }
  } else if (expectedConfig.isRemoteEnv) {
    if (identity.db !== expectedConfig.name || !identity.usr || identity.usr === identity.owner || identity.rolsuper || identity.rolcreatedb || identity.rolcreaterole) {
      throw new Error('Destino remoto rechazado: base o rol runtime no coincide con la política esperada.');
    }
  }
  return {
    appEnv: expectedConfig.appEnv, database: identity.db, username: identity.usr,
    host: expectedConfig.isDirectUatExport ? expectedConfig.host : addr,
    serverAddress: addr, port: identity.port, owner: identity.owner,
    transactionReadOnly: true, ...(expectedConfig.isDirectUatExport ? { tlsMode: 'verify-full', tlsVerified: true } : {}),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Uso: APP_ENV=local|uat|production node src/scripts/exportMasterDataReadOnly.js [--output <ruta AppData\TraceFlow\*.json>]\n');
    return;
  }
  if (!process.env.APP_ENV) throw new Error('Define APP_ENV explícitamente; no se infiere el destino.');
  const isDirectUatExport = process.env.APP_ENV === 'uat';
  let guards = null;
  let expectedConfig;
  let sequelize;
  let expectedRemoteTarget = null;
  if (isDirectUatExport) {
    const direct = buildUatConnectionProfile(process.env);
    expectedConfig = { appEnv: 'uat', name: direct.database, user: direct.username, host: direct.host, port: direct.port, isDirectUatExport: true, isRemoteEnv: true, isLocalOrTest: false };
    expectedRemoteTarget = { appEnv: 'uat', host: direct.host, database: direct.database };
    const { Sequelize } = require('sequelize');
    sequelize = new Sequelize(direct.database, direct.username, direct.password, { host: direct.host, port: direct.port, ...direct.sequelizeOptions });
  } else {
    require('../config/env');
    guards = require('../config/dbGuard');
    expectedConfig = guards.validateAndResolveDbConfig(process.env);
  }
  if (!['local', 'uat', 'production'].includes(expectedConfig.appEnv)) {
    throw new Error('El exportador solo admite APP_ENV=local, uat o production; TEST está excluido.');
  }
  if (expectedConfig.appEnv === 'local' &&
      (expectedConfig.host !== '127.0.0.1' || Number(expectedConfig.port) !== 5432 || expectedConfig.name !== 'sistema_enterprise')) {
    throw new Error('Destino local rechazado: se requiere 127.0.0.1:5432/sistema_enterprise.');
  }
  if (!isDirectUatExport) {
    expectedRemoteTarget = expectedConfig.isRemoteEnv ? guards.assertExpectedRemoteDatabaseTarget(process.env) : null;
    if (!expectedConfig.isRemoteEnv) guards.assertLocalDatabaseOnly(process.env);
  }

  const repoRoot = path.resolve(__dirname, '../../..');
  const outputPath = outputLocation(args.output, expectedConfig.appEnv, repoRoot);
  if (!sequelize) ({ sequelize } = require('../config/database'));
  let snapshot;
  try {
    await sequelize.authenticate();
    snapshot = await sequelize.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
      readOnly: true,
    }, async (transaction) => {
      await sequelize.query('SET TRANSACTION READ ONLY', { transaction });
      const identity = await verifyIdentityInTransaction(sequelize, transaction, expectedConfig, guards);
      const data = await collectSnapshot(sequelize, transaction);
      return { identity, data };
    });
  } finally {
    await sequelize.close();
  }

  const output = {
    generatedAt: new Date().toISOString(),
    sourceProfile: snapshot.identity.appEnv,
    identity: snapshot.identity,
    expectedRemoteTarget: expectedRemoteTarget ? { appEnv: expectedRemoteTarget.appEnv, host: expectedRemoteTarget.host, database: expectedRemoteTarget.database } : null,
    exportComplete: snapshot.data.schema.exportComplete,
    snapshot: snapshot.data,
    excludedFields: ['password_hash', 'session_token', 'email', 'telefono', 'numero_nomina', 'QR codes', 'tokens', 'session tables', 'inventory quantities and movement rows'],
    syntheticPolicy: 'TEST_ONLY rows omitted from catalogs; obvious QA/test/demo accounts omitted; other accounts are candidates only and require owner authorization.',
    sourcePolicy: 'Read-only repeatable-read snapshot. No migrations, seeds, writes, or operational rows are exported.',
  };
  output.initializationPreparation = require('./masterDataInitializationPlan').getInitializationPreparationStatus(output);
  output.schemaContract = {
    knownDifferences: KNOWN_SCHEMA_DIFFERENCES,
    excludedModelTables: OUT_OF_SCOPE_MODEL_TABLES,
    retiredOrAlternateTables: RETIRED_OR_ALTERNATE_TABLES,
    note: 'Las columnas no se renombran por semejanza; solo subareas.nomenclature y production_bom_items.bom_id son canónicas por modelos/migraciones vigentes. Los dos campos persistidos de tara faltantes siguen siendo una brecha de esquema/datos.',
  };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  const digest = crypto.createHash('sha256').update(fs.readFileSync(outputPath)).digest('hex').toUpperCase();
  process.stdout.write(`${JSON.stringify({ outputPath, sha256: digest, bytes: fs.statSync(outputPath).size, identity: snapshot.identity, catalogTables: snapshot.data.schema.presentCatalogTables.length, exportComplete: snapshot.data.schema.exportComplete, missingRequiredTables: snapshot.data.schema.missingRequiredTables.length, missingRequiredColumns: snapshot.data.schema.missingRequiredColumns.length, testOnlyExcluded: snapshot.data.testOnlyExcludedByTable, zeroOperationsVerified: snapshot.data.operationalCounts.zeroOperationsVerified })}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`Exportación detenida [${error.code || error.name || 'ERROR'}]; revisar configuración en el equipo autorizado sin compartir secretos.\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, hasTestOnlyMarker, isSyntheticAccount, filterExcludedRoleReferences, getAccountInventory, summarizeOperationCounts, getRequiredSchemaGaps, buildUatConnectionProfile, validateCatalogRelationships, KNOWN_SCHEMA_DIFFERENCES, OUT_OF_SCOPE_MODEL_TABLES, RETIRED_OR_ALTERNATE_TABLES, UAT_EXPORT_TARGET, outputLocation, SAFE_TABLES, EXPECTED_OPERATION_TABLES, OPERATION_TABLES, buildCatalogSelectSql, buildOperationCountSql };
