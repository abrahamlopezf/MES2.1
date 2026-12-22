'use strict';
const { check, norm } = require('./run01-drain.v5.cjs');
function assertClosureScope(activity, logs, session, drain, extruderId) {
  check(session?.status === 'ABIERTO' && Number(session.id) > 0, 'open shift required');
  check(Number(activity?.shift_session_id) === Number(session.id) && activity.shift_date === session.shift_date &&
    activity.shift_code === session.shift_code, 'activity must bind to the exact shift');
  const used = (activity.used_extruders || []).filter(m => m.has_qualifying_activity);
  check(used.length === 1 && Number(used[0].id) === Number(extruderId) &&
    Array.isArray(used[0].mixtures) && used[0].mixtures.length === 1 &&
    norm(used[0].mixtures[0].mixture_qr) === norm(drain.qr) &&
    Number(used[0].transitions || 0) === 0 && !(used[0].mixture_transfers || []).length,
    'shift has unrelated activity');
  check(Array.isArray(logs) && logs.length === 1 && norm(logs[0].from_mixture_qr_id) === norm(drain.qr) &&
    logs[0].actual_weight_kg == null && Number(logs[0].estimated_weight_kg) === 0.5 &&
    Number(logs[0].extruder_id) === Number(extruderId), 'only the isolated pending 0.5 kg scrap may be closed');
  return logs[0];
}
module.exports = { assertClosureScope };
