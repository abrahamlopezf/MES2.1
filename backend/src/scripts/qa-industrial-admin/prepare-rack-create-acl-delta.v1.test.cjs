'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { missingGrants, grantSql } = require('./prepare-rack-create-acl-delta.v1.cjs');
const { RACK_CREATE_ACL_PLAN } = require('./industrial-rack-create-acl.v1.cjs');
const admin = require('./apply-admin');

function client(present = [], sequencePresent = true, schema = 'public') {
  return { async query(sql, args) {
    if (sql.includes('has_column_privilege')) {
      assert.equal(args[0], 'traceflow_test_disposable_app');
      assert.equal(args[1], 'pti_racks');
      return { rows: args[2].map(column_name => ({ column_name, present: present.includes(column_name) })) };
    }
    if (sql.includes('has_sequence_privilege')) return { rows: [{ schema_name: schema, sequence_name: 'pti_racks_id_seq', present: sequencePresent }] };
    throw Error('Unexpected query');
  } };
}

test('emits only missing INSERT columns and resolved ID sequence USAGE', async () => {
  const columns = RACK_CREATE_ACL_PLAN.insertColumns.pti_racks;
  const grants = await missingGrants(client(columns.slice(1), false));
  assert.deepEqual(grants, [{ privilege: 'INSERT', table: 'pti_racks', columns: ['id'] },
    { privilege: 'USAGE', table: 'pti_racks', sequence: 'pti_racks_id_seq' }]);
  assert.equal(grants.map(grantSql)[0], 'GRANT INSERT (id) ON TABLE public.pti_racks TO traceflow_test_disposable_app');
  assert.equal(grants.map(grantSql)[1], 'GRANT USAGE ON SEQUENCE public.pti_racks_id_seq TO traceflow_test_disposable_app');
  assert.deepEqual(await missingGrants(client(columns)), []);
  assert.ok(admin.EFFECTIVE_ACL_PLAN.insertColumns.pti_racks.includes('id'));
});

test('rejects unexpected schema, columns and privileges', async () => {
  await assert.rejects(missingGrants(client([], false, 'other')), { code: 'RACK_CREATE_ACL_DELTA_INVALID' });
  for (const grant of [{ privilege: 'UPDATE', table: 'pti_racks', columns: ['id'] },
    { privilege: 'INSERT', table: 'pti_racks', columns: ['custody_shift_session_id'] },
    { privilege: 'INSERT', table: 'users', columns: ['id'] },
    { privilege: 'USAGE', table: 'pti_racks', sequence: 'x; DROP TABLE x' }]) {
    assert.throws(() => grantSql(grant), { code: 'RACK_CREATE_ACL_DELTA_INVALID' });
  }
});

test('captures exact Sequelize INSERT columns with beforeSave, without a connection', async () => {
  const { Sequelize, DataTypes } = require('sequelize');
  const sequelize = new Sequelize('offline', null, null, { dialect: 'postgres', logging: false });
  const Rack = require('../../modules/extrusion/models/ptiRack.model')(sequelize, DataTypes);
  const stop = new Error('capture-only'); let sql;
  sequelize.query = async statement => { sql = typeof statement === 'string' ? statement : statement.query; throw stop; };
  await assert.rejects(Rack.create({ rack_code: 'TEST_ONLY_RACK', qr_code: 'TEST_ONLY_QR', max_capacity: 100,
    current_quantity: 0, unit_price: 0, unit_weight_kg: null, status: 'VACIO', location_name: 'Extrusión' }), error => error === stop);
  const match = /^INSERT INTO "pti_racks" \(([^)]+)\) VALUES/.exec(sql);
  assert.ok(match);
  const columns = [...match[1].matchAll(/"([a-z_]+)"/g)].map(m => m[1]);
  assert.deepEqual(columns, [...RACK_CREATE_ACL_PLAN.insertColumns.pti_racks]);
});
