'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261206120000-reconcile-aggregate-inventory-legacy-columns');

const legacyColumns = [
  { name: 'qr_code_uuid', type: 'uuid', not_null: true },
  { name: 'qr_code_value', type: 'character varying(100)', not_null: true },
  { name: 'unit_id', type: 'integer', not_null: true },
  { name: 'location', type: 'character varying(100)', not_null: true },
];

function queryInterfaceFor({ tableExists = true, columns = legacyColumns, nullCounts = {} } = {}) {
  const statements = [];
  return {
    statements,
    sequelize: {
      transaction: async (callback) => callback({ id: 'aggregate-inventory-test' }),
      query: async (sql) => {
        statements.push(sql);
        if (sql.includes('FROM pg_class c') && sql.includes("c.relname = 'inventories'")) {
          return [tableExists ? [{ oid: '123' }] : [], {}];
        }
        if (sql.includes('FROM pg_attribute a')) return [columns, {}];
        if (sql.trimStart().startsWith('SELECT count(*) FILTER')) return [[nullCounts], {}];
        if (sql.trimStart().startsWith('ALTER TABLE public.inventories')) return [[], {}];
        throw new Error(`Consulta inesperada en prueba: ${sql.slice(0, 80)}`);
      },
    },
  };
}

test('relaja únicamente columnas heredadas que ya no pertenecen al modelo agregado', async () => {
  const queryInterface = queryInterfaceFor();

  await migration.up(queryInterface);

  assert.deepEqual(
    queryInterface.statements.filter((sql) => sql.trimStart().startsWith('ALTER TABLE')),
    [
      'ALTER TABLE public.inventories ALTER COLUMN "qr_code_uuid" DROP NOT NULL',
      'ALTER TABLE public.inventories ALTER COLUMN "qr_code_value" DROP NOT NULL',
      'ALTER TABLE public.inventories ALTER COLUMN "unit_id" DROP NOT NULL',
      'ALTER TABLE public.inventories ALTER COLUMN "location" DROP NOT NULL',
    ],
  );
  assert.equal(queryInterface.statements.some((sql) => /\b(DROP COLUMN|DELETE FROM|TRUNCATE)\b/i.test(sql)), false);
});

test('es idempotente cuando las columnas heredadas ya permiten NULL', async () => {
  const queryInterface = queryInterfaceFor({ columns: legacyColumns.map((column) => ({ ...column, not_null: false })) });

  await migration.up(queryInterface);

  assert.equal(queryInterface.statements.some((sql) => sql.trimStart().startsWith('ALTER TABLE')), false);
});

test('aborta si falta la tabla base o una columna tiene un tipo inesperado', async () => {
  const missingTable = queryInterfaceFor({ tableExists: false });
  await assert.rejects(() => migration.up(missingTable), /inventories no existe/);

  const incompatible = queryInterfaceFor({
    columns: legacyColumns.map((column) => column.name === 'qr_code_uuid' ? { ...column, type: 'text' } : column),
  });
  await assert.rejects(() => migration.up(incompatible), /columnas heredadas incompatibles/);
  assert.equal(incompatible.statements.some((sql) => sql.trimStart().startsWith('ALTER TABLE')), false);
});

test('el rollback se detiene sin DDL si ya existen valores nulos', async () => {
  const queryInterface = queryInterfaceFor({
    columns: legacyColumns.map((column) => ({ ...column, not_null: false })),
    nullCounts: { qr_code_uuid: 1, qr_code_value: 0, unit_id: 0, location: 0 },
  });

  await assert.rejects(() => migration.down(queryInterface), /qr_code_uuid=1/);
  assert.equal(queryInterface.statements.some((sql) => sql.trimStart().startsWith('ALTER TABLE')), false);
});

test('el rollback restablece NOT NULL solo si todos los valores son compatibles', async () => {
  const queryInterface = queryInterfaceFor({
    columns: legacyColumns.map((column) => ({ ...column, not_null: false })),
    nullCounts: { qr_code_uuid: 0, qr_code_value: 0, unit_id: 0, location: 0 },
  });

  await migration.down(queryInterface);

  assert.equal(queryInterface.statements.filter((sql) => sql.trimStart().startsWith('ALTER TABLE')).length, 4);
  assert.ok(queryInterface.statements.filter((sql) => sql.trimStart().startsWith('ALTER TABLE')).every((sql) => sql.endsWith('SET NOT NULL')));
});
