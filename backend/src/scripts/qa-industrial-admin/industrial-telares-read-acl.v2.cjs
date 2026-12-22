'use strict';

const { TELARES_READ_ACL_PLAN: v1 } = require('./industrial-telares-read-acl.v1.cjs');

// Column-scoped, read-only access required by the existing Telares GET views.
// The transfer-mode query reads only key/value. Recent roll projections include
// every declared operator-segment field, including Sequelize timestamps.
const TELARES_READ_ACL_PLAN = Object.freeze({
  ...v1,
  selectColumns: Object.freeze({
    ...v1.selectColumns,
    system_settings: Object.freeze(['key', 'value']),
    loom_pti_wip_items: Object.freeze([
      'id', 'loom_id', 'pti_product_id', 'source_rack_id', 'destination_subarea_id', 'source_qr_code',
      'color_snapshot', 'denier_snapshot', 'tape_width_mm_snapshot', 'quantity_remaining_spools',
      'unit_weight_kg', 'location_type', 'source_weighed_gross_weight_kg_snapshot',
      'source_weighed_material_net_weight_kg_snapshot', 'source_weighed_quantity_spools_snapshot',
      'weight_source', 'source_weighed_at_snapshot', 'unit_cost_per_kg', 'received_at',
    ]),
    viajero_roll_operator_segments: Object.freeze([
      'id', 'viajero_roll_id', 'operator_id', 'shift_number', 'meters_start', 'meters_end',
      'weight_start_kg', 'weight_end_kg', 'notes', 'recorded_by', 'created_at', 'updated_at',
    ]),
  }),
});

module.exports = { TELARES_READ_ACL_PLAN };
