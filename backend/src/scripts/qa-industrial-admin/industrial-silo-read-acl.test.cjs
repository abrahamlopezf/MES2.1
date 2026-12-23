'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SILO_READ_ACL_PLAN } = require('./industrial-silo-read-acl.v1.cjs');
const admin = require('./apply-admin');

test('silo FIFO read is column scoped and included in the guarded QA plan', () => {
  const columns = SILO_READ_ACL_PLAN.selectColumns.silo_receipt_lots;
  assert.deepEqual(columns, ['id','silo_id','invoice_folio','invoice_date','received_at','lot_kind',
    'material_id','quantity_received_kg','remaining_quantity_kg','invoice_currency',
    'invoice_unit_cost','unit_cost_mxn','unit_cost_usd','exchange_rate_mxn_per_usd']);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.selectColumns.silo_receipt_lots, columns);
  assert.ok(!admin.EFFECTIVE_ACL_PLAN.select.includes('silo_receipt_lots'));
  for (const kind of ['insert','update']) assert.ok(!SILO_READ_ACL_PLAN[kind].includes('silo_receipt_lots'));
  const source = fs.readFileSync(path.join(__dirname, '../../modules/extrusion/extrusion.service.js'), 'utf8');
  const query = source.split('async getSilos(')[1].split('async createSilo(')[0];
  assert.ok(query.includes('SiloReceiptLot.findAll'));
  for (const column of columns) assert.ok(query.includes(`'${column}'`), column);
  assert.ok(query.includes("...(allowCosts ? ['invoice_unit_cost'"));
  assert.doesNotThrow(() => admin.validateAclPlan());
});
