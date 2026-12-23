'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {
  isSyntheticAccount,
  getAccountInventory,
  summarizeOperationCounts,
  outputLocation,
  SAFE_TABLES,
  OPERATION_TABLES,
  buildCatalogSelectSql,
  buildOperationCountSql,
  getRequiredSchemaGaps,
  buildUatConnectionProfile,
  validateCatalogRelationships,
  KNOWN_SCHEMA_DIFFERENCES,
  OUT_OF_SCOPE_MODEL_TABLES,
  RETIRED_OR_ALTERNATE_TABLES,
  UAT_EXPORT_TARGET,
} = require('./exportMasterDataReadOnly');

test('account inventory excludes obvious synthetic accounts and marks all other accounts for owner authorization', () => {
  const inventory = getAccountInventory(
    [
      { id: 1, username: 'qa_operator', first_name: 'Synthetic', last_name: '', role_id: 3, is_active: true },
      { id: 2, username: 'mlopez', first_name: 'María', last_name: 'López', role_id: 3, is_active: true, password_hash: 'must never be read' },
    ],
    [{ id: 3, code: 'ALMACEN_SUPERVISOR', name: 'Supervisor', area_id: 4, subarea_id: null, is_active: true }],
    [{ id: 4, code: 'ALM', name: 'Almacén', is_active: true }],
    [],
    [{ id: 5, code: 'warehouse.read', name: 'Leer', module: 'warehouse' }],
    [{ role_id: 3, permission_id: 5 }],
  );

  assert.equal(inventory.excludedSynthetic, 1);
  assert.equal(inventory.accounts.length, 1);
  assert.equal(inventory.accounts[0].area.code, 'ALM');
  assert.equal(inventory.accounts[0].account_type, 'REQUIRES_OWNER_AUTHORIZATION');
  assert.deepEqual(inventory.accounts[0].permissions.map((permission) => permission.code), ['warehouse.read']);
  assert.equal(Object.hasOwn(inventory.accounts[0], 'password_hash'), false);
  assert.equal(isSyntheticAccount({ username: 'operador real' }), false);
});

test('zero operational state is reported only when all expected tables exist and all operational counts are zero', () => {
  const tableNames = [...OPERATION_TABLES, 'SequelizeMeta'];
  const counts = Object.fromEntries(OPERATION_TABLES.map((table) => [table, '0']));
  assert.equal(summarizeOperationCounts(OPERATION_TABLES, counts, tableNames).zeroOperationsVerified, true);
  assert.equal(summarizeOperationCounts(OPERATION_TABLES, counts, tableNames.filter((table) => table !== 'loom_runs')).zeroOperationsVerified, false);
  assert.equal(summarizeOperationCounts(OPERATION_TABLES, { ...counts, inventories: '1' }, tableNames).zeroOperationsVerified, false);
  assert.equal(summarizeOperationCounts(OPERATION_TABLES, counts, tableNames, ['inventories']).zeroOperationsVerified, false);
});

test('export column allowlist excludes credentials, tokens, QR codes, and operational balances', () => {
  const allowed = Object.values(SAFE_TABLES).flat();
  for (const sensitive of ['password_hash', 'session_token', 'email', 'qr_code', 'current_quantity', 'unit_price', 'unit_cost_per_kg']) {
    assert.equal(allowed.includes(sensitive), false, `${sensitive} must stay out of the export`);
  }
  assert.equal(SAFE_TABLES.materials.includes('deleted_at'), true);
  assert.equal(SAFE_TABLES.pti_products.includes('net_unit_weight_kg'), false);
  assert.equal(SAFE_TABLES.pti_racks, undefined);
  assert.equal(SAFE_TABLES.subareas.includes('nomenclature'), true);
  assert.equal(SAFE_TABLES.subareas.includes('code'), false);
  assert.equal(SAFE_TABLES.tags.includes('code'), false);
  assert.equal(SAFE_TABLES.production_bom_items.includes('bom_id'), true);
  assert.equal(SAFE_TABLES.production_bom_items.includes('production_bom_id'), false);
  assert.equal(OPERATION_TABLES.includes('process_runs'), true);
  for (const operationTable of [
    'qr_batches', 'qr_codes', 'qr_identity_requests', 'qr_identity_request_items', 'qr_area_assignments',
    'traceable_items', 'traceability_links', 'wip_inventories', 'viajero_rolls', 'viajero_routing_logs',
    'extrusion_scrap_logs', 'telares_scrap_logs', 'audit_logs',
  ]) assert.equal(OPERATION_TABLES.includes(operationTable), true, `${operationTable} must be verified empty`);
  assert.equal(SAFE_TABLES.materials.includes('uuid'), true);
  assert.equal(SAFE_TABLES.materials.includes('location_id'), false);
  assert.equal(SAFE_TABLES.looms.includes('rpm'), true);
  assert.equal(SAFE_TABLES.looms.includes('supported_bom_ids'), true);
  assert.equal(SAFE_TABLES.looms.includes('active_warp_rack_id'), false);
  assert.equal(SAFE_TABLES.looms.includes('current_wip_kg'), false);
  assert.equal(SAFE_TABLES.pti_products.includes('unit_weight_kg'), true);
  assert.equal(SAFE_TABLES.pti_products.includes('empty_spool_weight_kg'), true);
  assert.equal(SAFE_TABLES.storage_locations, undefined);
  assert.equal(SAFE_TABLES.production_bom_items.includes('bom_id'), true);
  assert.equal(SAFE_TABLES.production_bom_items.includes('pti_product_id'), true);
  assert.equal(SAFE_TABLES.production_bom_items.includes('consumption_g_per_m'), true);
  assert.equal(SAFE_TABLES.globo_specification_materials.includes('material_id'), true);
  assert.equal(SAFE_TABLES.laminado_specification_materials.includes('material_id'), true);
  assert.equal(OPERATION_TABLES.includes('globo_runs'), false);
  assert.equal(OPERATION_TABLES.includes('laminado_runs'), false);
});

test('export queries name only allowlisted columns and count operational rows through a primary-key column', () => {
  const select = buildCatalogSelectSql('users', ['id', 'username', 'is_active']);
  assert.equal(select, 'SELECT "id", "username", "is_active" FROM "public"."users" ORDER BY "id"');
  assert.equal(select.includes('to_jsonb'), false);
  assert.equal(select.includes('password_hash'), false);
  assert.equal(buildOperationCountSql('inventory_movements', 'id'), 'SELECT COUNT("id")::bigint AS row_count FROM "public"."inventory_movements"');
});

test('export completeness names missing required tables and columns', () => {
  const tableNames = [...Object.keys(SAFE_TABLES), ...OPERATION_TABLES];
  const available = new Map(Object.entries(SAFE_TABLES).map(([table, columns]) => [table, new Set(columns)]));
  assert.deepEqual(getRequiredSchemaGaps(tableNames, available), { missingTables: [], missingColumns: [] });
  available.get('materials').delete('deleted_at');
  const gaps = getRequiredSchemaGaps(tableNames.filter((table) => table !== 'areas'), available);
  assert.equal(gaps.missingTables.includes('areas'), true);
  assert.equal(gaps.missingTables.includes('loom_runs'), false);
  assert.equal(gaps.missingColumns.some((entry) => entry.table === 'materials' && entry.column === 'deleted_at'), true);
});

test('UAT connection profile requires independent exact target parameters and verified TLS without a URL', () => {
  const valid = {
    APP_ENV: 'uat', TRACEFLOW_UAT_EXPORT_HOST: UAT_EXPORT_TARGET.host,
    TRACEFLOW_UAT_EXPORT_PORT: '5432', TRACEFLOW_UAT_EXPORT_DATABASE: 'neondb',
    TRACEFLOW_UAT_EXPORT_USERNAME: 'traceflow_uat_reader', TRACEFLOW_UAT_EXPORT_PASSWORD: 'a'.repeat(64),
    PGSSLMODE: 'verify-full',
  };
  const profile = buildUatConnectionProfile(valid);
  assert.equal(profile.host, UAT_EXPORT_TARGET.host);
  assert.equal(profile.port, 5432);
  assert.deepEqual(profile.sequelizeOptions.dialectOptions.ssl, { require: true, rejectUnauthorized: true, servername: UAT_EXPORT_TARGET.host });
  assert.equal(Object.hasOwn(profile, 'connectionString'), false);
  assert.throws(() => buildUatConnectionProfile({ ...valid, TRACEFLOW_UAT_EXPORT_HOST: 'other.neon.tech' }), /Hostname UAT/);
  assert.throws(() => buildUatConnectionProfile({ ...valid, TRACEFLOW_UAT_EXPORT_HOST: 'ep-test-pooler.c-11.us-east-1.aws.neon.tech' }), /Hostname UAT/);
  assert.throws(() => buildUatConnectionProfile({ ...valid, PGSSLMODE: 'require' }), /verify-full/);
  assert.throws(() => buildUatConnectionProfile({ ...valid, APP_ENV: 'production' }), /APP_ENV=uat/);
});

test('schema contract separates canonical names, virtual/non-persisted fields, and excluded model-only tables', () => {
  assert.equal(SAFE_TABLES.subareas.includes('nomenclature'), true);
  assert.equal(SAFE_TABLES.subareas.includes('code'), false);
  assert.equal(SAFE_TABLES.production_bom_items.includes('bom_id'), true);
  assert.equal(SAFE_TABLES.production_bom_items.includes('production_bom_id'), false);
  assert.equal(SAFE_TABLES.pti_products.includes('net_unit_weight_kg'), false);
  assert.equal(SAFE_TABLES.material_categories, undefined);
  assert.equal(SAFE_TABLES.shifts, undefined);
  assert.equal(KNOWN_SCHEMA_DIFFERENCES.versionedPersistedColumns.length, 2);
  assert.deepEqual(KNOWN_SCHEMA_DIFFERENCES.renamedColumns, []);
  assert.equal(KNOWN_SCHEMA_DIFFERENCES.contractMismatches.length, 2);
  assert.equal(OUT_OF_SCOPE_MODEL_TABLES.length, 4);
  assert.ok(RETIRED_OR_ALTERNATE_TABLES.some((item) => item.table === 'material_categories' && item.classification === 'retired'));
});

test('catalog relationship validator identifies broken references and accepts coherent identities', () => {
  const catalog = {
    areas: [{ id: 1 }], subareas: [{ id: 2, area_id: 1 }], roles: [{ id: 3, area_id: 1, subarea_id: 2 }],
    permissions: [{ id: 4 }], role_permissions: [{ role_id: 3, permission_id: 4 }],
    users: [{ id: 5, role_id: 3 }],
  };
  assert.equal(validateCatalogRelationships(catalog).allResolved, true);
  catalog.users[0].role_id = 99;
  const broken = validateCatalogRelationships(catalog);
  assert.equal(broken.allResolved, false);
  assert.equal(broken.unresolved[0].targetId, 99);
});

test('UAT SQL reader allowlist matches the executable exporter without widening to retired or out-of-scope tables', () => {
  const sqlPath = path.resolve(__dirname, '../../../docs/qa/UTA_TEMP_READER.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const allowBlock = sql.match(/INSERT INTO pg_temp\.traceflow_uat_reader_allow VALUES([\s\S]*?);/i)?.[1] || '';
  const sqlPairs = [...allowBlock.matchAll(/\('([^']+)','([^']+)'\)/g)].map((match) => `${match[1]}.${match[2]}`).sort();
  const exporterPairs = Object.entries(SAFE_TABLES).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`)).sort();
  assert.deepEqual(sqlPairs, exporterPairs);
  const operationBlock = sql.match(/INSERT INTO pg_temp\.traceflow_uat_reader_operations VALUES([\s\S]*?);/i)?.[1] || '';
  const sqlOperations = [...operationBlock.matchAll(/\('([^']+)'\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(sqlOperations, [...OPERATION_TABLES].sort());
  assert.equal(/ALTER\s+TABLE|CREATE\s+TABLE\s+public\./i.test(sql), false);
  assert.equal(/TO\s+PUBLIC|FROM\s+PUBLIC/i.test(sql), false);
});

test('PowerShell uses independent UAT parameters and a secure password prompt, never a connection URI', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '../../../docs/qa/Run-UtaMasterDataExport.ps1'), 'utf8');
  for (const item of ['Hostname directo Neon UAT', 'Puerto PostgreSQL UAT', 'Base de datos UAT', 'Usuario temporal de solo lectura', '-AsSecureString', 'PGSSLMODE = \'verify-full\'']) {
    assert.equal(script.includes(item), true, `missing ${item}`);
  }
  assert.equal(/Read-Host[^\r\n]*connection string/i.test(script), false);
  assert.equal(/postgres(?:ql)?:\/\//i.test(script), false);
  assert.equal(script.includes('TRACEFLOW_UAT_EXPORT_PASSWORD'), true);
});

test('TEST_ONLY markers nested in JSON configuration are recognized and excluded', () => {
  const { hasTestOnlyMarker } = require('./exportMasterDataReadOnly');
  assert.equal(hasTestOnlyMarker({ name: 'Material A', config: { labels: ['TEST_ONLY_FIXTURE'] } }), true);
  assert.equal(hasTestOnlyMarker({ name: 'Material A', config: { labels: ['REAL_APPROVED'] } }), false);
});

test('export path stays under the private TraceFlow directory and outside the repository', () => {
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = path.join(path.parse(process.cwd()).root, 'Users', 'owner', 'AppData', 'Local');
  const repo = path.resolve('C:/workspace/TraceFlow');
  const output = outputLocation(undefined, 'local', repo);
  assert.equal(output.startsWith(path.join(process.env.LOCALAPPDATA, 'TraceFlow')), true);
  assert.throws(() => outputLocation(path.join(repo, 'export.json'), 'local', repo), /LOCALAPPDATA/);
  if (previous === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previous;
});
