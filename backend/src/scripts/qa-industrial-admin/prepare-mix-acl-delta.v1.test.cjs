'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MIX_ACL_PLAN } = require('./industrial-mix-acl.v1.cjs');
const { missingGrants, grantSql } = require('./prepare-mix-acl-delta.v1.cjs');

function fakeClient({ missing = () => false, badColumn = false, badSequence = false } = {}) {
  return { async query(sql, args) {
    if (sql.includes('has_column_privilege')) {
      const [, table, columns, privilege] = args;
      return { rows: (badColumn ? columns.slice(1) : columns).map(column_name => ({
        column_name, present: !missing(privilege, table, column_name),
      })) };
    }
    if (sql.includes('has_sequence_privilege')) {
      const table = args[1];
      return { rows: [{ schema_name: badSequence ? 'other' : 'public', sequence_name: table + '_id_seq',
        present: !missing('USAGE', table, 'id') }] };
    }
    throw new Error('Unexpected SQL');
  } };
}
test('only missing approved column and ID sequence privileges are emitted', async () => {
  const grants = await missingGrants(fakeClient({ missing: (priv, table, col) =>
    (priv === 'INSERT' && table === 'process_preparations' && col === 'id') ||
    (priv === 'UPDATE' && table === 'extruder_queues' && col === 'output_pti_color') ||
    (priv === 'USAGE' && table === 'process_preparations') }));
  assert.equal(grants.length, 3);
  const sql = grants.map(grantSql);
  assert.ok(sql.includes('GRANT INSERT (id) ON TABLE public.process_preparations TO traceflow_test_disposable_app'));
  assert.ok(sql.includes('GRANT UPDATE (output_pti_color) ON TABLE public.extruder_queues TO traceflow_test_disposable_app'));
  assert.ok(sql.includes('GRANT USAGE ON SEQUENCE public.process_preparations_id_seq TO traceflow_test_disposable_app'));
  assert.deepEqual(await missingGrants(fakeClient()), []);
});
test('missing schema objects and unapproved grants fail closed', async () => {
  await assert.rejects(missingGrants(fakeClient({ badColumn: true })), { code: 'MIX_ACL_DELTA_INVALID' });
  await assert.rejects(missingGrants(fakeClient({ badSequence: true })), { code: 'MIX_ACL_DELTA_INVALID' });
  for (const grant of [
    { privilege: 'DELETE', table: 'process_preparations', columns: ['id'] },
    { privilege: 'INSERT', table: 'notifications', columns: ['id'] },
    { privilege: 'UPDATE', table: 'extruder_queues', columns: ['status'] },
    { privilege: 'SELECT', table: 'process_preparations', columns: ['id; DROP TABLE x'] },
    { privilege: 'USAGE', table: 'notifications', sequence: 'notifications_id_seq' },
  ]) assert.throws(() => grantSql(grant), { code: 'MIX_ACL_DELTA_INVALID' });
  assert.equal(Object.keys(MIX_ACL_PLAN.insertColumns).length, 3);
});
