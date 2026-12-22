'use strict';

// A prepared mix is queued EN_ESPERA. Production requires the separately
// authorized queue-switch UI action, with no displacement of other work.
const { activateQueueThroughUi } = require('./run07-queue-activation-ui.v1.cjs');

function requireBinding({ runId, queue, extruderId, formulaId, sessionId, journal } = {}) {
  const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
  if (!['RUN-12', 'RUN-13', 'RUN-17'].includes(runId) || typeof journal !== 'function' ||
      ![queue?.id, extruderId, formulaId, sessionId, queue?.process_preparation_id].every(positive) ||
      queue.status !== 'EN_ESPERA' || Number(queue.extruder_id) !== Number(extruderId) ||
      Number(queue.formula_id) !== Number(formulaId) || Number(queue.shift_session_id) !== Number(sessionId) ||
      !String(queue.consumption_order_qr_id || '').trim()) {
    throw Object.assign(new Error('Queue activation requires the exact waiting TEST_ONLY preparation and open session.'),
      { code: 'INDUSTRIAL_PREPARED_QUEUE_BINDING_INVALID' });
  }
  return { extruderId: Number(extruderId), source: { formulaId: Number(formulaId) } };
}

async function activatePreparedQueueThroughUi(page, binding) {
  const scenario = requireBinding(binding);
  const { runId, queue, sessionId, journal } = binding;
  const result = await activateQueueThroughUi(page, { queue, scenario, sessionId,
    journal: event => journal({ ...event, runId }) });
  return result.row;
}

module.exports = { requireBinding, activatePreparedQueueThroughUi };
