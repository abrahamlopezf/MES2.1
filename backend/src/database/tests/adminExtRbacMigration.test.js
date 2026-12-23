'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../migrations/20261212180000-initialize-extrusion-admin-user-permissions');

const requiredUserPermissions = ['users.read', 'users.create', 'users.update'];

function createQueryInterface({ role = null, areaId = 42 } = {}) {
  const transaction = { id: 'isolated-migration-test' };
  const calls = [];
  const sequelize = {
    async transaction(callback) { return callback(transaction); },
    async query(sql, options = {}) {
      calls.push({ sql, options });
      assert.equal(options.transaction, transaction);
      if (sql.includes('SELECT id FROM areas')) return [[{ id: areaId }], {}];
      if (sql.includes("SELECT id, area_id, subarea_id, level, is_active, deleted_at FROM roles")) {
        return [role ? [role] : [], {}];
      }
      if (sql.includes('INSERT INTO roles')) return [[{ id: 99, area_id: areaId, subarea_id: null, level: 50, is_active: true, deleted_at: null }], {}];
      if (sql.includes('SELECT id, code FROM permissions')) {
        return [requiredUserPermissions.map((code, index) => ({ id: index + 1, code })), {}];
      }
      if (sql.includes('SELECT p.code FROM role_permissions')) return [requiredUserPermissions.map((code) => ({ code })), {}];
      return [[], {}];
    },
  };
  return { sequelize, calls };
}

test('ADMIN_EXT migration creates only the area-bound user-management profile and minimal user permissions', async () => {
  const queryInterface = createQueryInterface();
  await migration.up(queryInterface);

  const roleInsert = queryInterface.calls.find(({ sql }) => sql.includes('INSERT INTO roles'));
  assert.match(roleInsert.sql, /'ADMIN_EXT'/);
  assert.match(roleInsert.sql, /:areaId, NULL, 50/);
  const permissionLinks = queryInterface.calls.find(({ sql }) => sql.includes('INSERT INTO role_permissions'));
  assert.deepEqual(permissionLinks.options.replacements.codes, requiredUserPermissions);
  assert.ok(!permissionLinks.options.replacements.codes.includes('users.delete'));
  assert.ok(queryInterface.calls.every(({ options }) => options.transaction));
});

test('ADMIN_EXT migration fails closed when an existing role belongs to another area', async () => {
  const queryInterface = createQueryInterface({ role: {
    id: 7, area_id: 8, subarea_id: null, level: 50, is_active: true, deleted_at: null,
  } });

  await assert.rejects(migration.up(queryInterface), /área, nivel o estado incompatible/);
  assert.equal(queryInterface.calls.some(({ sql }) => sql.includes('INSERT INTO role_permissions')), false);
});

test('historical Telares migration no longer inserts synthetic user records', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const migrationPath = path.join(__dirname, '../migrations/20261025000000-enhance-telares-spec-wip-rolls.js');
  const source = fs.readFileSync(migrationPath, 'utf8');
  assert.doesNotMatch(source, /INSERT\s+INTO\s+users/i);
  assert.match(source, /INSERT INTO roles/);
  assert.match(source, /INSERT INTO looms/);
});
