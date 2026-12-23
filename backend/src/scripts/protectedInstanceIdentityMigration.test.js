'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../database/migrations/20261222100000-create-protected-instance-identity');

const validEnv = {
  TRACEFLOW_INSTANCE_ID: '01a29afe-aa91-7b1f-80ef-f519410af1dd',
  TRACEFLOW_PROJECT_ID: 'calm-butterfly-07615137',
  DATABASE_EXPECTED_NAME: 'traceflow_prod',
  TRACEFLOW_RUNTIME_ROLE: 'traceflow_prod_runtime',
};

function fakeSequelize({ rowOverride = {}, databaseName = validEnv.DATABASE_EXPECTED_NAME } = {}) {
  const calls = [];
  return {
    calls,
    async transaction(callback) { return callback({ id: 'transaction' }); },
    async query(sql, options = {}) {
      calls.push({ sql, options });
      if (sql.includes('SELECT current_database()')) return [[{ database_name: databaseName }], {}];
      if (sql.includes('FROM public.traceflow_instance_identity')) return [[{
        singleton_id: 1,
        instance_id: validEnv.TRACEFLOW_INSTANCE_ID,
        project_id: validEnv.TRACEFLOW_PROJECT_ID,
        database_name: validEnv.DATABASE_EXPECTED_NAME,
        can_select: true,
        can_write: false,
        ...rowOverride,
      }], {}];
      return [[], {}];
    },
  };
}

test('protected identity migration validates target and installs an immutable runtime-readable identity', async () => {
  const sequelize = fakeSequelize();
  await migration.up({ sequelize }, { env: validEnv });
  assert.equal(sequelize.calls.some(({ sql }) => sql.includes('ON CONFLICT (singleton_id) DO NOTHING')), true);
  assert.equal(sequelize.calls.some(({ sql }) => sql.includes('REVOKE ALL ON TABLE public.traceflow_instance_identity FROM PUBLIC')), true);
  assert.equal(sequelize.calls.some(({ sql }) => sql.includes('GRANT SELECT ON TABLE public.traceflow_instance_identity TO "traceflow_prod_runtime"')), true);
});

test('protected identity migration fails closed for wrong destination or mismatched identity', async () => {
  await assert.rejects(() => migration.up({ sequelize: fakeSequelize({ databaseName: 'other_db' }) }, { env: validEnv }), /destination mismatch/);
  await assert.rejects(() => migration.up({ sequelize: fakeSequelize({ rowOverride: { project_id: 'other-project' } }) }, { env: validEnv }), /identity row or runtime ACL mismatch/);
  await assert.rejects(() => migration.up({ sequelize: fakeSequelize() }, { env: { ...validEnv, TRACEFLOW_INSTANCE_ID: '' } }), /requires TRACEFLOW_INSTANCE_ID/);
});

test('automatic down migration refuses to remove the persistent identity', async () => {
  await assert.rejects(() => migration.down(), /cannot be removed/);
});
