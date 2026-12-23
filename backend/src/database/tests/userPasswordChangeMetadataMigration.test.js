'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261205130000-reconcile-user-password-change-metadata');

function queryInterfaceFor(columns, rowsWithChangedCount = false, rowsWithChangedAt = false) {
  const statements = [];
  const currentColumns = columns.map((column) => ({ ...column }));
  const sequelize = {
    transaction: async (callback) => callback({ id: 'qa-user-metadata' }),
    query: async (sql) => {
      statements.push(sql);
      if (sql.includes('SELECT c.relkind AS kind')) return [[{ kind: 'r' }], {}];
      if (sql.includes('SELECT a.attname AS name')) return [currentColumns, {}];
      if (sql.includes('ADD COLUMN password_change_count')) {
        currentColumns.push({ ...expectedColumns[0], comment: null });
        return [[], {}];
      }
      if (sql.includes('ADD COLUMN last_password_change_at')) {
        currentColumns.push({ ...expectedColumns[1], comment: null });
        return [[], {}];
      }
      if (sql.includes('COMMENT ON COLUMN public.users.')) {
        const name = sql.includes('password_change_count') ? 'password_change_count' : 'last_password_change_at';
        currentColumns.find((column) => column.name === name).comment = migration.__test.CREATED_BY_MARKER;
        return [[], {}];
      }
      if (sql.includes('DROP COLUMN ')) {
        const name = sql.match(/DROP COLUMN (\w+)/)[1];
        currentColumns.splice(currentColumns.findIndex((column) => column.name === name), 1);
        return [[], {}];
      }
      if (sql.includes('SELECT EXISTS')) {
        const changed = sql.includes('password_change_count <> 0') ? rowsWithChangedCount : rowsWithChangedAt;
        return [[{ has_values: changed }], {}];
      }
      return [[], {}];
    },
  };
  return { sequelize, statements };
}

const expectedColumns = [
  { name: 'password_change_count', type: 'integer', notNull: true, default: '0', comment: null },
  { name: 'last_password_change_at', type: 'timestamp with time zone', notNull: false, default: null, comment: null },
];

test('adds only the two confirmed missing authentication columns with safe defaults', async () => {
  const queryInterface = queryInterfaceFor([]);
  await migration.up(queryInterface);
  assert.ok(queryInterface.statements.some((sql) => sql.includes('ADD COLUMN password_change_count INTEGER NOT NULL DEFAULT 0')));
  assert.ok(queryInterface.statements.some((sql) => sql.includes('ADD COLUMN last_password_change_at TIMESTAMPTZ NULL')));
  assert.equal(queryInterface.statements.filter((sql) => sql.includes('ADD COLUMN')).length, 2);
});

test('leaves a compatible pre-existing schema and its comments untouched', async () => {
  const columns = expectedColumns.map((column) => ({ ...column, comment: 'catalog metadata retained' }));
  const queryInterface = queryInterfaceFor(columns);
  await migration.up(queryInterface);
  assert.equal(queryInterface.statements.some((sql) => /ALTER TABLE|COMMENT ON COLUMN/.test(sql)), false);
});

test('rejects an incompatible pre-existing column before running DDL', async () => {
  const columns = [{ ...expectedColumns[0], type: 'bigint' }];
  const queryInterface = queryInterfaceFor(columns);
  await assert.rejects(() => migration.up(queryInterface), /estructura incompatible/);
  assert.equal(queryInterface.statements.some((sql) => /ALTER TABLE|COMMENT ON COLUMN/.test(sql)), false);
});

test('rollback removes only migration-owned columns with no recorded password changes', async () => {
  const columns = expectedColumns.map((column) => ({ ...column, comment: migration.__test.CREATED_BY_MARKER }));
  const queryInterface = queryInterfaceFor(columns);
  await migration.down(queryInterface);
  assert.deepEqual(queryInterface.statements.filter((sql) => sql.includes('DROP COLUMN')).map((sql) => sql.match(/DROP COLUMN (\w+)/)[1]), [
    'last_password_change_at', 'password_change_count',
  ]);
});

test('rollback refuses to discard a password change count or timestamp', async () => {
  const columns = expectedColumns.map((column) => ({ ...column, comment: migration.__test.CREATED_BY_MARKER }));
  const queryInterface = queryInterfaceFor(columns, true, false);
  await assert.rejects(() => migration.down(queryInterface), /contiene datos de autenticación/);
  assert.equal(queryInterface.statements.some((sql) => sql.includes('DROP COLUMN')), false);
});
