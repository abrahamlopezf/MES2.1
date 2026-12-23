'use strict';

// Captured from the RUN-07 WIP ingress/changeover Sequelize statements.
// No purge-material, special-scrap, legacy backflush or other branch is granted.
const RUN07_INGRESS_ACL_PLAN = Object.freeze({
  select: [], insert: [], update: [], namedSequences: [],
  selectColumns: Object.freeze({
    extrusion_transitions: ['purge_weighed_by','remnant_weighed_by','started_by','created_at','updated_at'],
    extrusion_scrap_logs: ['source_material_id','source_qr_code_id'],
    extrusion_production_entries: ['destination_subarea_id','destination_route','mixture_balance_before_kg',
      'mixture_balance_after_kg','mixture_cost_per_kg','transformed_cost_index_snapshot','pti_transformed_cost_per_kg',
      'recorded_by','voided_by','void_reason','notes','created_at','updated_at'],
  }),
  insertColumns: Object.freeze({
    extrusion_transitions: ['id','extruder_id','from_queue_id','to_queue_id','from_mixture_qr','to_mixture_qr','status',
      'shift_code','shift_session_id','purge_weight_kg','purge_weighed_by','purge_weighed_at','remnant_weight_kg',
      'remnant_weighed_by','remnant_weighed_at','started_at','started_by','notes','created_at','updated_at'],
    extrusion_scrap_logs: ['id','extruder_id','from_mixture_qr_id','to_mixture_qr_id','scrap_weight_kg','transition_id',
      'source_production_entry_id','category','color','estimated_weight_kg','actual_weight_kg','valuation_unit_cost',
      'valuation_total_cost','valuation_status','source_material_id','source_lote_id','from_mix_share','to_mix_share',
      'shift_code','shift_session_id','mixture_consumption_applied','actual_weight_method','weighed_by','weighed_at',
      'reason','notes','logged_by','created_at','updated_at'],
    extrusion_production_entries: ['id','shift_session_id','process_preparation_id','queue_id','extruder_id',
      'destination_subarea_id','destination_route','mixture_qr','rack_id','pti_product_id','pti_color_snapshot','pieces',
      'net_weight_kg','mixture_consumed_kg','standard_unit_weight_kg','mixture_balance_before_kg','mixture_balance_after_kg',
      'weight_source','mixture_cost_per_kg','transformed_cost_index_snapshot','pti_transformed_cost_per_kg','production_value',
      'recorded_by','recorded_at','notes','created_at','updated_at'],
  }),
  updateColumns: Object.freeze({
    pti_racks: ['current_pti_type_id','current_pti_product_id','destination_subarea_id','destination_route',
      'current_quantity','unit_weight_kg','unit_price','unit_cost_per_kg','status'],
  }),
});
module.exports = { RUN07_INGRESS_ACL_PLAN };
