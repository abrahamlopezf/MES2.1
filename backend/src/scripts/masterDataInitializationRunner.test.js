'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SAFE_TABLES, OPERATION_TABLES } = require('./exportMasterDataReadOnly');
const { IMPORT_ORDER } = require('./masterDataInitializationPlan');
const { runMasterDataInitialization, buildLoadPlan, validateTargetIdentity } = require('./masterDataInitializationRunner');

const expectedTarget = {
  database: 'traceflow_prod', username: 'traceflow_master_data_import', owner: 'traceflow_owner',
  configuredHost: 'db.example.invalid', port: 5432, instanceId: 'a1b2c3d4-e5f6-4789-8123-abcdef012345',
  projectId: 'calm-butterfly-07615137', identityDatabase: 'traceflow_prod',
};

function sourceExport() {
  const masterData = Object.fromEntries(IMPORT_ORDER.map((table) => [table, []]));
  masterData.material_families = [{ id: 5, uuid: '70000000-0000-4000-8000-000000000005', code: 'MP-', name: 'Materia prima', is_active: true, deleted_at: null }];
  masterData.material_codes = [{ id: 7, uuid: '70000000-0000-4000-8000-000000000007', code: 'RES-1', name: 'Resina', is_active: true, deleted_at: null }];
  masterData.materials = [{ id: 11, uuid: '70000000-0000-4000-8000-000000000011', family_id: 5, material_code_id: 7, internal_consecutive: '001', internal_code: 'MP-RES-1-001', name: 'Resina aprobada', is_active: true, deleted_at: null }];
  masterData.roles = [{ id: 3, name: 'Administrador de Almacén', code: 'ADMIN_ALM', is_system: true, is_active: true, area_id: 1, subarea_id: null, level: 5 }];
  masterData.extruders = [{ id: 17, code: 'EXT-17', is_active: true }];
  masterData.formulas = [{ id: 19, code: 'F-19', name: 'Fórmula autorizada', allowed_extruders: [17], restricted_extruders: [], is_active: true }];
  masterData.formula_ingredients = [{ id: 23, formula_id: 19, material_id: 11, quantity: 100, percentage: 100, unit: 'KG', restricted_machine_ids: [17] }];
  return {
    sourceProfile: 'uat', exportComplete: true,
    initializationApproval: { approvedRoleCodes: ['ADMIN_ALM'] },
    snapshot: {
      schema: {
        exportComplete: true,
        requiredCatalogTables: [...IMPORT_ORDER],
        presentCatalogTables: [...IMPORT_ORDER],
        missingCatalogTables: [],
        missingRequiredTables: [],
        missingRequiredColumns: [],
        relationshipValidation: { allResolved: true, unresolvedCount: 0 },
        foreignKeys: [
          { source_table: 'materials', source_column: 'family_id', target_table: 'material_families', target_column: 'id' },
          { source_table: 'materials', source_column: 'material_code_id', target_table: 'material_codes', target_column: 'id' },
          { source_table: 'formula_ingredients', source_column: 'formula_id', target_table: 'formulas', target_column: 'id' },
          { source_table: 'formula_ingredients', source_column: 'material_id', target_table: 'materials', target_column: 'id' },
        ],
        primaryKeys: Object.fromEntries(IMPORT_ORDER.map((table) => [table, ['id']])),
      },
      masterData,
      operationalCounts: { zeroOperationsVerified: true },
    },
  };
}

function fakeAdapter({ failOnTable = null, priorBatch = null } = {}) {
  const calls = { writes: 0, rows: [], updates: [], mappings: [], rolledBack: false, completed: false };
  const columns = new Map(Object.entries(SAFE_TABLES).map(([table, fields]) => [table, new Set(fields)]));
  for (const table of OPERATION_TABLES) if (!columns.has(table)) columns.set(table, new Set(['id']));
  columns.set('master_data_initialization_batches', new Set(['source_sha256', 'target_database', 'target_instance_id', 'source_profile', 'table_row_counts', 'status', 'started_at', 'completed_at']));
  columns.set('master_data_initialization_mappings', new Set(['source_sha256', 'source_table', 'source_key', 'target_id']));
  const db = {
    async transaction(callback, options) {
      calls.readOnly = options.readOnly;
      try { return await callback({}); }
      catch (error) { calls.rolledBack = true; throw error; }
    },
    async lock() {},
    async identity() { return { ...expectedTarget, serverAddress: '192.0.2.8', identityRowCount: 1, identityWritableByUser: false, ssl: true, isSuperuser: false, canCreateDatabase: false, canCreateRole: false }; },
    async schema() { return columns; },
    async batch() { return priorBatch; },
    async mappingCount() { return Object.fromEntries(IMPORT_ORDER.map((table) => [table, sourceExport().snapshot.masterData[table].length])); },
    async operationCounts() { return Object.fromEntries(OPERATION_TABLES.map((table) => [table, 0])); },
    async tableCounts() { return Object.fromEntries(IMPORT_ORDER.map((table) => [table, 0])); },
    async insertBatch() { calls.writes += 1; },
    async insertRow(table, values) {
      calls.writes += 1;
      if (table === failOnTable) throw new Error('fixture insert failure');
      const id = calls.rows.length + 101;
      calls.rows.push({ table, id, values });
      return id;
    },
    async updateRow(table, id, values) { calls.writes += 1; calls.updates.push({ table, id, values }); },
    async insertMapping(...args) { calls.mappings.push(args.slice(1, 3)); },
    async completeBatch() { calls.completed = true; },
  };
  return { db, calls, columns };
}

test('buildLoadPlan rejects missing source primary keys and non-id foreign-key contracts', () => {
  const source = sourceExport();
  delete source.snapshot.schema.primaryKeys.materials;
  assert.throws(() => buildLoadPlan(source), (error) => error.code === 'MASTER_DATA_SOURCE_PRIMARY_KEY_MISSING' || error.code === 'MASTER_DATA_SOURCE_PRIMARY_KEY_UNSUPPORTED');
  const bad = sourceExport();
  bad.snapshot.schema.foreignKeys.push({ source_table: 'materials', source_column: 'family_id', target_table: 'material_families', target_column: 'code' });
  assert.throws(() => buildLoadPlan(bad), (error) => error.code === 'MASTER_DATA_FOREIGN_KEY_UNSUPPORTED');
  const composite = sourceExport();
  composite.snapshot.schema.foreignKeys.push(
    { source_table: 'roles', source_column: 'area_id', target_table: 'areas', target_column: 'id' },
    { source_table: 'roles', source_column: 'subarea_id', target_table: 'subareas', target_column: 'id' },
    { source_table: 'roles', source_column: 'area_id', target_table: 'subareas', target_column: 'area_id' },
    { source_table: 'subareas', source_column: 'area_id', target_table: 'areas', target_column: 'id' },
  );
  const compositePlan = buildLoadPlan(composite);
  assert.equal(compositePlan.verifiedCompositeReferences.length, 1);
  assert.equal(compositePlan.foreignKeys.some((relation) => relation.source_table === 'roles' && relation.target_column !== 'id'), false);
  const wrongProfile = sourceExport();
  wrongProfile.sourceProfile = 'industrial-disposable';
  assert.throws(() => buildLoadPlan(wrongProfile), (error) => error.code === 'MASTER_DATA_SOURCE_PROFILE_REJECTED');
});

test('target identity fails closed for wrong database, owner, role, TLS, instance, or privileged role', () => {
  const valid = { ...expectedTarget, identityRowCount: 1, identityWritableByUser: false, ssl: true, isSuperuser: false, canCreateDatabase: false, canCreateRole: false };
  assert.equal(validateTargetIdentity(valid, expectedTarget).database, expectedTarget.database);
  for (const change of [
    { database: 'other' }, { owner: 'other' }, { username: expectedTarget.owner }, { identityDatabase: 'other' },
    { ssl: false }, { instanceId: '00000000-0000-4000-8000-000000000000' }, { isSuperuser: true },
  ]) assert.throws(() => validateTargetIdentity({ ...valid, ...change }, expectedTarget), (error) => error.code === 'MASTER_DATA_TARGET_IDENTITY_REJECTED');
  assert.throws(() => validateTargetIdentity({ ...valid, identityRowCount: 0 }, expectedTarget), (error) => error.code === 'MASTER_DATA_TARGET_IDENTITY_REJECTED');
  assert.throws(() => validateTargetIdentity({ ...valid, identityWritableByUser: true }, expectedTarget), (error) => error.code === 'MASTER_DATA_TARGET_IDENTITY_REJECTED');
});

test('Neon client TLS verification remains valid when the proxy terminates TLS before PostgreSQL', async () => {
  const { createSequelizeAdapter } = require('./masterDataInitializationRunner');
  const sequelize = {
    config: { host: expectedTarget.configuredHost },
    options: { dialectOptions: { ssl: { require: true, rejectUnauthorized: true } } },
    async query() {
      return [{
        database: expectedTarget.database,
        username: expectedTarget.username,
        server_address: '192.0.2.8',
        port: 5432,
        owner: expectedTarget.owner,
        is_superuser: false,
        can_create_database: false,
        can_create_role: false,
        instance_id: expectedTarget.instanceId,
        project_id: expectedTarget.projectId,
        identity_database: expectedTarget.database,
        identity_row_count: 1,
        identity_writable_by_user: false,
        server_side_ssl: false,
      }];
    },
  };
  const identity = await createSequelizeAdapter(sequelize).identity({});
  assert.equal(identity.ssl, true);
  assert.equal(identity.serverSideSsl, false);
  assert.equal(validateTargetIdentity(identity, expectedTarget).database, expectedTarget.database);

  sequelize.options.dialectOptions.ssl.rejectUnauthorized = false;
  assert.equal((await createSequelizeAdapter(sequelize).identity({})).ssl, false);
});

test('dry-run validates an empty target without writes or a production ledger', async () => {
  const { db, calls } = fakeAdapter();
  const result = await runMasterDataInitialization({ adapter: db, exportDocument: sourceExport(), sourceSha256: 'A'.repeat(64), expectedTarget, dryRun: true });
  assert.equal(result.status, 'DRY_RUN_READY');
  assert.equal(calls.readOnly, true);
  assert.equal(calls.writes, 0);
});

test('apply remaps foreign keys and deferred array references in one transaction and records idempotency mappings', async () => {
  const { db, calls } = fakeAdapter();
  const result = await runMasterDataInitialization({ adapter: db, exportDocument: sourceExport(), sourceSha256: 'B'.repeat(64), expectedTarget, dryRun: false });
  assert.equal(result.status, 'APPLIED');
  assert.equal(calls.readOnly, false);
  assert.equal(calls.completed, true);
  assert.equal(calls.mappings.length, calls.rows.length);
  const material = calls.rows.find((row) => row.table === 'materials');
  const formula = calls.rows.find((row) => row.table === 'formulas');
  const ingredient = calls.rows.find((row) => row.table === 'formula_ingredients');
  assert.equal(material.values.family_id, calls.rows.find((row) => row.table === 'material_families').id);
  assert.equal(material.values.material_code_id, calls.rows.find((row) => row.table === 'material_codes').id);
  assert.deepEqual(formula.values, { code: 'F-19', name: 'Fórmula autorizada', is_active: true });
  assert.deepEqual(calls.updates.find((row) => row.table === 'formulas').values.allowed_extruders, [calls.rows.find((row) => row.table === 'extruders').id]);
  assert.equal(ingredient.values.formula_id, formula.id);
  assert.equal(ingredient.values.material_id, material.id);
  assert.deepEqual(calls.updates.find((row) => row.table === 'formula_ingredients').values.restricted_machine_ids, [calls.rows.find((row) => row.table === 'extruders').id]);
});

test('an import error rolls back and a matching completed source hash is a no-op', async () => {
  const failing = fakeAdapter({ failOnTable: 'materials' });
  await assert.rejects(runMasterDataInitialization({ adapter: failing.db, exportDocument: sourceExport(), sourceSha256: 'C'.repeat(64), expectedTarget, dryRun: false }), /fixture insert failure/);
  assert.equal(failing.calls.rolledBack, true);

  const source = sourceExport();
  const completeCounts = Object.fromEntries(IMPORT_ORDER.map((table) => [table, source.snapshot.masterData[table].length]));
  const prior = { status: 'COMPLETE', target_database: expectedTarget.database, target_instance_id: expectedTarget.instanceId, table_row_counts: completeCounts };
  const completed = fakeAdapter({ priorBatch: prior });
  const result = await runMasterDataInitialization({ adapter: completed.db, exportDocument: source, sourceSha256: 'D'.repeat(64), expectedTarget, dryRun: false });
  assert.equal(result.status, 'ALREADY_APPLIED');
  assert.equal(completed.calls.writes, 0);

  const inconsistent = fakeAdapter({ priorBatch: { ...prior, table_row_counts: { ...completeCounts, materials: 999 } } });
  await assert.rejects(
    runMasterDataInitialization({ adapter: inconsistent.db, exportDocument: source, sourceSha256: 'D'.repeat(64), expectedTarget, dryRun: true }),
    (error) => error.code === 'MASTER_DATA_PRIOR_BATCH_INCONSISTENT',
  );
  assert.equal(inconsistent.calls.writes, 0);
});
