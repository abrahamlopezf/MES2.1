'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TELARES_READ_ACL_PLAN } = require('./industrial-telares-read-acl.v2.cjs');
const admin = require('./apply-admin');

test('Telares read views use only column-scoped access for lookup, WIP, and roll history', () => {
  const columns = ['loom_id','bom_id','warp_rack_id','weft_rack_id','weight_planned_kg',
    'total_pti_consumed_kg','rolls_produced_count','notes','updated_at'];
  assert.deepEqual(TELARES_READ_ACL_PLAN.selectColumns.loom_runs, columns);
  assert.deepEqual(TELARES_READ_ACL_PLAN.select, []);
  assert.deepEqual(TELARES_READ_ACL_PLAN.insert, []);
  assert.deepEqual(TELARES_READ_ACL_PLAN.update, []);
  assert.deepEqual(TELARES_READ_ACL_PLAN.insertColumns, {});
  assert.deepEqual(TELARES_READ_ACL_PLAN.updateColumns, {});
  assert.equal(admin.EFFECTIVE_ACL_PLAN.select.includes('loom_runs'), false);
  assert.ok(columns.every(column => admin.EFFECTIVE_ACL_PLAN.selectColumns.loom_runs.includes(column)));
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.insertColumns.loom_runs, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.updateColumns.loom_runs, undefined);

  assert.deepEqual(TELARES_READ_ACL_PLAN.selectColumns.system_settings, ['key', 'value']);
  assert.deepEqual(TELARES_READ_ACL_PLAN.selectColumns.loom_pti_wip_items, [
    'id', 'loom_id', 'pti_product_id', 'source_rack_id', 'destination_subarea_id', 'source_qr_code',
    'color_snapshot', 'denier_snapshot', 'tape_width_mm_snapshot', 'quantity_remaining_spools',
    'unit_weight_kg', 'location_type', 'source_weighed_gross_weight_kg_snapshot',
    'source_weighed_material_net_weight_kg_snapshot', 'source_weighed_quantity_spools_snapshot',
    'weight_source', 'source_weighed_at_snapshot', 'unit_cost_per_kg', 'received_at',
  ]);
  assert.deepEqual(TELARES_READ_ACL_PLAN.selectColumns.viajero_roll_operator_segments, [
    'id', 'viajero_roll_id', 'operator_id', 'shift_number', 'meters_start', 'meters_end',
    'weight_start_kg', 'weight_end_kg', 'notes', 'recorded_by', 'created_at', 'updated_at',
  ]);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.selectColumns.system_settings,
    ['key', 'value', 'updated_by', 'updated_at']);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.selectColumns.viajero_roll_operator_segments,
    TELARES_READ_ACL_PLAN.selectColumns.viajero_roll_operator_segments);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.insertColumns.system_settings, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.updateColumns.system_settings, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.insertColumns.viajero_roll_operator_segments, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.updateColumns.viajero_roll_operator_segments, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.insertColumns.loom_pti_wip_items, undefined);
  assert.deepEqual(admin.EFFECTIVE_ACL_PLAN.updateColumns.loom_pti_wip_items, undefined);

  const service = fs.readFileSync(path.join(__dirname, '../../modules/telares/telares.service.js'), 'utf8');
  const query = service.split('async getLooms(')[1].split('\n  async ', 1)[0];
  assert.ok(query.includes('model: LoomRun'));
  assert.ok(query.includes("as: 'runs'"));
  assert.ok(query.includes("where: { status: 'EN_PROCESO' }"));
  const transferMode = service.split('async getPtiTransferMode(')[1].split('\n  async ', 1)[0];
  assert.ok(transferMode.includes("attributes: ['key', 'value']"));
  const recentRolls = service.split('async getRecentViajeroRolls(')[1].split('\n  async ', 1)[0];
  assert.ok(recentRolls.includes("model: ViajeroRollOperatorSegment"));
  const wipProjection = service.split('const loomPtiWipRows = await LoomPtiWip.findAll({')[1].split('where:', 1)[0];
  assert.ok(wipProjection.includes('attributes: ['));
  assert.doesNotThrow(() => admin.validateAclPlan());
});
