'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { missingGrants, grantSql } = require('./prepare-silo-read-acl-delta.v1.cjs');
const { SILO_READ_ACL_PLAN: plan } = require('./industrial-silo-read-acl.v1.cjs');

function client(missing = []) {
  return { async query(sql, [role, table, columns, privilege]) {
    assert.match(sql, /has_column_privilege/);
    assert.equal(role, 'traceflow_test_disposable_app');
    assert.equal(table, 'silo_receipt_lots');
    assert.equal(privilege, 'SELECT');
    return { rows: columns.map(column_name => ({ column_name, present: !missing.includes(column_name) })) };
  } };
}

test('only missing approved silo columns are granted', async () => {
  assert.deepEqual(await missingGrants(client()), []);
  const grants = await missingGrants(client(['id', 'silo_id']));
  assert.deepEqual(grants, [{ privilege: 'SELECT', table: 'silo_receipt_lots', columns: ['id','silo_id'] }]);
  assert.equal(grantSql(grants[0]), 'GRANT SELECT (id,silo_id) ON TABLE public.silo_receipt_lots TO traceflow_test_disposable_app');
  assert.equal(plan.selectColumns.silo_receipt_lots.length, 14);
});

test('rejects unrelated grants and incomplete metadata', async () => {
  await assert.rejects(missingGrants({ query: async () => ({ rows: [] }) }), { code: 'SILO_READ_ACL_DELTA_INVALID' });
  for (const grant of [ { privilege: 'UPDATE', table: 'silo_receipt_lots', columns: ['id'] },
    { privilege: 'SELECT', table: 'silo_receipt_lots', columns: ['notes'] },
    { privilege: 'SELECT', table: 'users', columns: ['id'] },
    { privilege: 'USAGE', table: 'silo_receipt_lots', sequence: 'silo_receipt_lots_id_seq' } ]) {
    assert.throws(() => grantSql(grant), { code: 'SILO_READ_ACL_DELTA_INVALID' });
  }
});
