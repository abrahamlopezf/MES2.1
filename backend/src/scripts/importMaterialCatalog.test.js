'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareProductionImportConnection, verifyProductionImportPrivileges, sha256, classifyOutcome } = require('./importMaterialCatalog');

function fixture(overrides = {}) {
  const env = {
    APP_ENV: 'production',
    DATABASE_URL: 'postgres://runtime@db.invalid/traceflow_prod?sslmode=verify-full',
    MIGRATOR_DATABASE_URL: 'postgres://migrator@db.invalid/traceflow_prod?sslmode=verify-full',
    CATALOG_IMPORT_DATABASE_URL: 'postgres://catalog_import@db.invalid/traceflow_prod?sslmode=verify-full',
    CATALOG_IMPORT_EXPECTED_USER: 'catalog_import',
    CATALOG_IMPORT_APPROVAL_REF: 'approval-2026-01',
    CATALOG_IMPORT_APPLY_ENABLED: 'true',
    CATALOG_IMPORT_PRODUCTION_APPROVED: 'true',
    ...overrides,
  };
  const guards = {
    assertExpectedRemoteDatabaseTarget: (value) => {
      const url = new URL(value.DATABASE_URL);
      assert.equal(url.hostname, 'db.invalid');
      assert.equal(url.pathname, '/traceflow_prod');
      if (url.searchParams.get('sslmode') !== 'verify-full') throw new Error('sslmode=verify-full requerido');
      return { appEnv: 'production', host: 'db.invalid', database: 'traceflow_prod' };
    },
    parseDatabaseUrlSafe: (value) => {
      const url = new URL(value);
      return { hostname: url.hostname, database: url.pathname.slice(1) };
    },
  };
  return { env, guards };
}

test('production apply selects the direct importer role after verifying target and approvals', () => {
  const { env, guards } = fixture();
  const username = prepareProductionImportConnection(env, { appEnv: 'production' }, guards, 'approval-2026-01');
  assert.equal(username, 'catalog_import');
  assert.equal(new URL(env.DATABASE_URL).username, 'catalog_import');
});

test('production apply rejects other environments and incomplete approvals', () => {
  const { env, guards } = fixture();
  assert.throws(() => prepareProductionImportConnection(env, { appEnv: 'uat' }, guards, 'approval-2026-01'), /solo se permiten en Producción/);
  const missing = fixture({ CATALOG_IMPORT_PRODUCTION_APPROVED: 'false' });
  assert.throws(() => prepareProductionImportConnection(missing.env, { appEnv: 'production' }, missing.guards, 'approval-2026-01'), /aprobación/);
});

test('production apply rejects runtime, migrator, pooler, and wrong-project import identities', () => {
  const sameRuntime = fixture({ CATALOG_IMPORT_DATABASE_URL: 'postgres://runtime@db.invalid/traceflow_prod?sslmode=verify-full', CATALOG_IMPORT_EXPECTED_USER: 'runtime' });
  assert.throws(() => prepareProductionImportConnection(sameRuntime.env, { appEnv: 'production' }, sameRuntime.guards, 'approval-2026-01'), /distinto de runtime y migrador/);

  const sameMigrator = fixture({ CATALOG_IMPORT_DATABASE_URL: 'postgres://migrator@db.invalid/traceflow_prod?sslmode=verify-full', CATALOG_IMPORT_EXPECTED_USER: 'migrator' });
  assert.throws(() => prepareProductionImportConnection(sameMigrator.env, { appEnv: 'production' }, sameMigrator.guards, 'approval-2026-01'), /distinto de runtime y migrador/);

  const pooler = fixture({ CATALOG_IMPORT_DATABASE_URL: 'postgres://catalog_import@db-pooler.invalid/traceflow_prod?sslmode=verify-full' });
  assert.throws(() => prepareProductionImportConnection(pooler.env, { appEnv: 'production' }, pooler.guards, 'approval-2026-01'), /sin pooler/);

  const wrongProject = fixture({ CATALOG_IMPORT_DATABASE_URL: 'postgres://catalog_import@other.invalid/traceflow_prod?sslmode=verify-full' });
  assert.throws(() => prepareProductionImportConnection(wrongProject.env, { appEnv: 'production' }, wrongProject.guards, 'approval-2026-01'), /mismo proyecto\/base/);
});

test('production import requires only scoped SELECT/INSERT/UPDATE privileges', async () => {
  const safe = {
    username: 'catalog_import', database_create: false, schema_create: false, has_role_memberships: false, writes_outside_catalog: false,
    families_select: true, codes_select: true, codes_insert: true, codes_update: false, codes_delete: false, codes_truncate: false,
    materials_select: true, materials_insert: true, materials_update: true, materials_delete: false, materials_truncate: false,
    brands_select: true, types_select: true, units_select: true, locations_select: true,
    codes_sequence_usage: true, materials_sequence_usage: true,
  };
  await assert.doesNotReject(() => verifyProductionImportPrivileges({ query: async () => [[safe]] }));
  await assert.rejects(() => verifyProductionImportPrivileges({ query: async () => [[{ ...safe, materials_delete: true }]] }), /insuficientes o excesivos/);
  await assert.rejects(() => verifyProductionImportPrivileges({ query: async () => [[{ ...safe, writes_outside_catalog: true }]] }), /insuficientes o excesivos/);
  await assert.rejects(() => verifyProductionImportPrivileges({ query: async () => [[{ ...safe, brands_select: false }]] }), /insuficientes o excesivos/);
});

test('import reports distinguish validation conflicts from transaction failures', () => {
  assert.deepEqual(classifyOutcome([{ code: 'FAMILY_REFERENCE_REQUIRED' }], null), { outcome: 'validation_conflicts', exitCode: 2 });
  assert.deepEqual(classifyOutcome([], new Error('transaction')), { outcome: 'transaction_error', exitCode: 3 });
  assert.deepEqual(classifyOutcome([], null), { outcome: 'success', exitCode: 0 });
  assert.equal(sha256(Buffer.from('candidate')), 'DDA18A0E21AE47C53B4309434CBC02AE8BF764FA83A6DEFBB719431242722AA7');
});
