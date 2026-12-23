'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Sequelize, DataTypes } = require('sequelize');
const { MIX_ACL_PLAN: plan } = require('./industrial-mix-acl.v1.cjs');

function columns(sql) { return [...sql.matchAll(/"([a-z_][a-z0-9_]*)"/g)].map(match => match[1]); }
test('Sequelize INSERT and RETURNING columns are covered by the scoped QA plan', async () => {
  const sequelize = new Sequelize({ dialect: 'postgres', logging: false });
  const Preparation = require('../../modules/formulas/processPreparation.model')(sequelize, DataTypes);
  const Input = require('../../modules/formulas/processPreparationInput.model')(sequelize, DataTypes);
  const Queue = require('../../modules/extrusion/models/extruderQueue.model')(sequelize, DataTypes);
  let sql;
  const stop = Object.assign(new Error('Offline SQL capture'), { code: 'OFFLINE_CAPTURE' });
  sequelize.query = async query => { sql = typeof query === 'string' ? query : query.query; throw stop; };
  try {
    const cases = [
      ['process_preparations', Preparation, { folio: 'TEST_ONLY', shift_session_id: 1, formula_id: 1,
        from_area_id: 1, to_area_id: 1, destination_qr_code_id: 1, total_quantity: 0, unit: 'KG',
        status: 'PREPARADA', notes: 'TEST_ONLY', prepared_by: 1, prepared_at: new Date(), metadata: {} }],
      ['process_preparation_inputs', Input, { preparation_id: 1, formula_item_id: 1, source_traceable_item_id: 1,
        source_qr_code_id: 1, material_id: 1, quantity: 1, unit: 'KG', balance_before: 1, balance_after: 0,
        source_lote_id: 1, source_lot_number: 'TEST_ONLY', unit_cost_snapshot: 0, extended_cost_snapshot: 0 }],
      ['extruder_queues', Queue, { extruder_id: 1, shift_session_id: 1, consumption_order_qr_id: 'TEST_ONLY',
        formula_id: 1, process_preparation_id: 1, mixture_balance_initial_kg: 500, priority: 1,
        status: 'EN_ESPERA', is_silo_kit: false, notes: 'TEST_ONLY' }],
    ];
    for (const [table, model, values] of cases) {
      sql = null;
      await assert.rejects(model.create(values), error => error.code === 'OFFLINE_CAPTURE');
      const match = sql.match(/^INSERT INTO "[^"]+" \(([^)]+)\).* RETURNING (.+);$/);
      assert.ok(match, 'Expected PostgreSQL INSERT RETURNING');
      for (const field of columns(match[1])) assert.ok(plan.insertColumns[table].includes(field), table + ' INSERT ' + field);
      const selected = plan.selectColumns[table] || [];
      const existingQueueSelect = ['id','extruder_id','consumption_order_qr_id','consumption_order_id','formula_id',
        'process_preparation_id','shift_session_id','mixture_balance_initial_kg','output_pti_product_id',
        'output_pti_color','priority','status','is_silo_kit','notes','created_at','updated_at'];
      for (const field of columns(match[2])) assert.ok((table === 'extruder_queues' ? existingQueueSelect : selected).includes(field),
        table + ' RETURNING ' + field);
    }
  } finally { await sequelize.close(); }
});
test('plan contains no notification, silo, master data or destructive grants', () => {
  assert.deepEqual(plan.select, []);
  assert.deepEqual(plan.insert, []);
  assert.deepEqual(plan.update, []);
  for (const kind of ['selectColumns','insertColumns','updateColumns']) {
    assert.ok(Object.keys(plan[kind]).every(table => ['process_preparations','process_preparation_inputs','extruder_queues'].includes(table)));
  }
  assert.deepEqual(plan.updateColumns.extruder_queues, ['output_pti_product_id','output_pti_color']);
});
