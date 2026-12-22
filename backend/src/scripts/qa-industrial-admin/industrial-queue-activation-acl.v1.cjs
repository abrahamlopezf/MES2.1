'use strict';

// RUN-07 switch with no active queue, no purge, no displaced batch and no group prioritization.
// ExtruderQueue.save() emits status, priority and updated_at. updated_at is already
// covered by RUN16_ACL_PLAN. The load event uses the existing traceability_events INSERT.
const QUEUE_ACTIVATION_ACL_PLAN = Object.freeze({
  select: [], insert: [], update: [], namedSequences: [],
  selectColumns: Object.freeze({}), insertColumns: Object.freeze({}),
  updateColumns: Object.freeze({ extruder_queues: Object.freeze(['status', 'priority']) }),
});
module.exports = { QUEUE_ACTIVATION_ACL_PLAN };
