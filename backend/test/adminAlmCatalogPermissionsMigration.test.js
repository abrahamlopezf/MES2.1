'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../src/database/migrations/20261219090000-grant-admin-alm-catalog-permissions');

test('ADMIN_ALM catalog permission migration is retry-safe and adds only three area-scoped grants', async () => {
  const calls = [];
  const sequelize = {
    async transaction(callback) {
      return callback({ id: 'transaction' });
    },
    async query(sql, options) {
      calls.push({ sql, options });
      if (sql.includes('SELECT COUNT(*)::integer AS grant_count')) return [[{ grant_count: 3 }], {}];
      return [[], {}];
    },
  };

  await migration.up({ sequelize });

  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ options }) => options.transaction.id === 'transaction'));
  assert.match(calls[0].sql, /code = 'ALMACEN'/);
  assert.match(calls[0].sql, /code = 'ADMIN_ALM'/);
  assert.match(calls[0].sql, /area_id = warehouse_area_id/);
  for (const code of migration.CATALOG_PERMISSION_CODES) assert.match(calls[0].sql, new RegExp(code.replace('.', '\\.')));
  assert.match(calls[1].sql, /INSERT INTO role_permissions/);
  assert.match(calls[1].sql, /r\.code = 'ADMIN_ALM'/);
  assert.match(calls[1].sql, /a\.code = 'ALMACEN'/);
  assert.match(calls[1].sql, /ON CONFLICT DO NOTHING/);
  assert.doesNotMatch(calls[0].sql, /existing_grant_count/);
  assert.match(calls[0].sql, /active_role_count <> 1/);
  assert.doesNotMatch(calls[1].sql, /WAREHOUSEMAN|masterdata\.|users\.|warehouse\.|inventory\./);
  assert.doesNotMatch(calls[1].sql, /;\s*(?:UPDATE|DELETE|TRUNCATE)\b/i);
  assert.match(calls[2].sql, /grant_count/);
});
