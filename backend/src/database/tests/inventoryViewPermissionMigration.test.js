'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261206135000-register-inventory-view-permission');

function queryInterfaceFor() {
  const statements = [];
  return {
    statements,
    sequelize: {
      transaction: async (callback) => callback({ id: 'rbac-catalog-contract' }),
      query: async (sql, options) => { statements.push({ sql, options }); return [[], {}]; },
    },
  };
}

test('registra solo las definiciones de permisos usadas por los perfiles de área versionados', async () => {
  const qi = queryInterfaceFor();
  await migration.up(qi);
  assert.equal(qi.statements.length, migration.__test.PERMISSIONS.length);
  assert.deepEqual(qi.statements.map(({ options }) => options.replacements.code), migration.__test.PERMISSIONS.map(({ code }) => code));
  for (const { sql } of qi.statements) {
    assert.match(sql, /INSERT INTO public\.permissions/);
    assert.match(sql, /WHERE NOT EXISTS/);
    assert.doesNotMatch(sql, /role_permissions|\bGRANT\b|\bDELETE\b|\bUPDATE\b/i);
  }
});

test('no elimina definiciones que pueden tener asignaciones', async () => {
  const qi = queryInterfaceFor();
  await migration.down(qi);
  assert.equal(qi.statements.length, 0);
});
