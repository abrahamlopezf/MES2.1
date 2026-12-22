'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { missingGrants, grantSql } = require('./prepare-queue-activation-acl-delta.v1.cjs');
const { QUEUE_ACTIVATION_ACL_PLAN } = require('./industrial-queue-activation-acl.v1.cjs');
const admin = require('./apply-admin');

function client(present) {
  return { async query(sql, args) {
    assert.match(sql, /has_column_privilege/);
    assert.equal(args[0], 'traceflow_test_disposable_app');
    assert.equal(args[1], 'extruder_queues');
    return { rows: args[2].map(column_name => ({ column_name, present: present.includes(column_name) })) };
  } };
}

test('grants only missing queue activation columns', async () => {
  const grants = await missingGrants(client(['status']));
  assert.deepEqual(grants, [{ privilege: 'UPDATE', table: 'extruder_queues', columns: ['priority'] }]);
  assert.equal(grantSql(grants[0]), 'GRANT UPDATE (priority) ON TABLE public.extruder_queues TO traceflow_test_disposable_app');
  assert.deepEqual(await missingGrants(client(['status', 'priority'])), []);
  assert.deepEqual(QUEUE_ACTIVATION_ACL_PLAN.updateColumns.extruder_queues, ['status', 'priority']);
  assert.ok(admin.EFFECTIVE_ACL_PLAN.updateColumns.extruder_queues.includes('status'));
});

test('rejects invalid column evidence and unapproved grants', async () => {
  await assert.rejects(missingGrants({ query: async () => ({ rows: [] }) }), { code: 'QUEUE_ACTIVATION_ACL_DELTA_INVALID' });
  for (const g of [{ privilege: 'UPDATE', table: 'extruder_queues', columns: ['notes'] },
    { privilege: 'DELETE', table: 'extruder_queues', columns: ['status'] },
    { privilege: 'UPDATE', table: 'users', columns: ['status'] },
    { privilege: 'UPDATE', table: 'extruder_queues', columns: ['status', 'status'] }]) {
    assert.throws(() => grantSql(g), { code: 'QUEUE_ACTIVATION_ACL_DELTA_INVALID' });
  }
});

test('captures Sequelize activation SQL without connecting to a database', async () => {
  const { Sequelize, DataTypes } = require('sequelize');
  const sequelize = new Sequelize('offline', null, null, { dialect: 'postgres', logging: false });
  const Queue = require('../../modules/extrusion/models/extruderQueue.model')(sequelize, DataTypes);
  const stop = new Error('capture-only');
  let sql;
  sequelize.query = async statement => { sql = statement; throw stop; };
  const q = Queue.build({ id: 3, extruder_id: 2, consumption_order_qr_id: 'TEST_ONLY', formula_id: 8,
    process_preparation_id: 6, shift_session_id: 4, priority: 1, status: 'EN_ESPERA',
    is_silo_kit: false, created_at: new Date(0), updated_at: new Date(0) }, { isNewRecord: false, raw: true });
  q.status = 'ACTIVA'; q.shift_session_id = 4; q.priority = 2;
  await assert.rejects(q.save(), error => error === stop);
  assert.match(typeof sql === 'string' ? sql : sql.query, /^UPDATE "extruder_queues" SET "status"=\$1,"priority"=\$2,"updated_at"=\$3 WHERE "id" = \$4;?$/);
});
