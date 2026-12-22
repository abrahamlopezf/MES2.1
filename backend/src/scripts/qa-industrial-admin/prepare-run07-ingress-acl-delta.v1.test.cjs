'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { missingGrants, grantSql } = require('./prepare-run07-ingress-acl-delta.v1.cjs');
const { RUN07_INGRESS_ACL_PLAN: plan } = require('./industrial-run07-ingress-acl.v1.cjs');
const admin = require('./apply-admin');

function client(missing = () => false, badSequence = false) {
  return { async query(sql, args) {
    if (sql.includes('has_column_privilege')) {
      const [role, table, columns, privilege] = args;
      assert.equal(role, 'traceflow_test_disposable_app');
      return { rows: columns.map(column_name => ({ column_name, present: !missing(privilege, table, column_name) })) };
    }
    if (sql.includes('has_sequence_privilege')) return { rows: [{ schema_name: badSequence ? 'other' : 'public',
      sequence_name: `${args[1]}_id_seq`, present: !missing('USAGE', args[1], 'id') }] };
    throw Error('Unexpected SQL');
  } };
}

test('only missing approved columns and ID sequences produce grants', async () => {
  const grants = await missingGrants(client((p, t, c) =>
    (p === 'INSERT' && t === 'extrusion_production_entries' && c === 'id') ||
    (p === 'UPDATE' && t === 'pti_racks' && c === 'status') ||
    (p === 'SELECT' && t === 'extrusion_scrap_logs' && c === 'source_qr_code_id') ||
    (p === 'USAGE' && t === 'extrusion_transitions')));
  assert.equal(grants.length, 4);
  const sql = grants.map(grantSql);
  assert.ok(sql.includes('GRANT UPDATE (status) ON TABLE public.pti_racks TO traceflow_test_disposable_app'));
  assert.ok(sql.includes('GRANT USAGE ON SEQUENCE public.extrusion_transitions_id_seq TO traceflow_test_disposable_app'));
  assert.deepEqual(await missingGrants(client()), []);
  assert.ok(admin.EFFECTIVE_ACL_PLAN.insertColumns.extrusion_production_entries.includes('rack_id'));
  assert.equal(Object.keys(plan.insertColumns).length, 3);
});

test('rejects malformed evidence and unrelated grants', async () => {
  await assert.rejects(missingGrants(client(() => false, true)), { code: 'RUN07_INGRESS_ACL_DELTA_INVALID' });
  await assert.rejects(missingGrants({ query: async () => ({ rows: [] }) }), { code: 'RUN07_INGRESS_ACL_DELTA_INVALID' });
  for (const grant of [{ privilege: 'DELETE', table: 'pti_racks', columns: ['status'] },
    { privilege: 'UPDATE', table: 'pti_racks', columns: ['weighed_by'] },
    { privilege: 'INSERT', table: 'inventory_movements', columns: ['id'] },
    { privilege: 'USAGE', table: 'users', sequence: 'users_id_seq' }]) {
    assert.throws(() => grantSql(grant), { code: 'RUN07_INGRESS_ACL_DELTA_INVALID' });
  }
});
