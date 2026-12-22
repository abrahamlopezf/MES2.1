'use strict';

const { ACTION_API_PATH, assertActionRequest } = require('./run07-production-change.visible.v5.cjs');
const API_ORIGIN = 'http://127.0.0.1:4001';

function validateChangeoverRequest(request, binding, shiftCode) {
  const url = new URL(request.url());
  if (request.method() !== 'POST' || url.origin !== API_ORIGIN || url.pathname !== ACTION_API_PATH || url.search) {
    throw Object.assign(new Error('RUN-07 write is outside the authorized switch route.'), { code: 'RUN07_WRITE_SCOPE_INVALID' });
  }
  const body = request.postDataJSON();
  const allowed = new Set(['queue_id', 'scrap_items', 'purge_percentage', 'purge_weight_kg', 'remnant_weight_kg',
    'remaining_mix_disposition', 'notes', 'shift_code']);
  if (!body || Object.keys(body).some(key => !allowed.has(key)) || !shiftCode || body.shift_code !== shiftCode) {
    throw Object.assign(new Error('RUN-07 write contains unexpected fields or a different shift.'), { code: 'RUN07_WRITE_PAYLOAD_INVALID' });
  }
  assertActionRequest(body, binding);
  return true;
}

module.exports = { validateChangeoverRequest };
