'use strict';

// GET /api/telares/looms includes the LoomRun model without an attributes
// projection. These are the remaining ORM-declared columns needed by that
// read-only endpoint. They complete the existing RUN16 column-scoped grant.
const TELARES_READ_ACL_PLAN = Object.freeze({
  select: [],
  insert: [],
  update: [],
  selectColumns: Object.freeze({
    loom_runs: Object.freeze([
      'loom_id', 'bom_id', 'warp_rack_id', 'weft_rack_id', 'weight_planned_kg',
      'total_pti_consumed_kg', 'rolls_produced_count', 'notes', 'updated_at',
    ]),
  }),
  insertColumns: Object.freeze({}),
  updateColumns: Object.freeze({}),
  namedSequences: [],
});

module.exports = { TELARES_READ_ACL_PLAN };
