'use strict';

// Exact INSERT projection captured from PtiRack.create with the beforeSave hook.
const RACK_CREATE_ACL_PLAN = Object.freeze({
  select: [], insert: [], update: [], namedSequences: [], selectColumns: Object.freeze({}), updateColumns: Object.freeze({}),
  insertColumns: Object.freeze({ pti_racks: Object.freeze(['id','rack_code','qr_code','current_pti_type_id',
    'current_pti_product_id','destination_subarea_id','destination_route','current_quantity','min_capacity','max_capacity',
    'status','location_name','unit_price','unit_weight_kg','container_type','tare_weight_kg','created_at','updated_at']) }),
});
module.exports = { RACK_CREATE_ACL_PLAN };
