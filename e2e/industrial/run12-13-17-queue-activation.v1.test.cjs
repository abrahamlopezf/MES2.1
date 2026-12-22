'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requireBinding } = require('./run12-13-17-queue-activation.v1.cjs');

function binding(runId = 'RUN-12') {
  return { runId, queue: { id: 4, extruder_id: 2, formula_id: 3, shift_session_id: 8,
    process_preparation_id: 9, consumption_order_qr_id: 'TEST_ONLY_QR', status: 'EN_ESPERA' },
    extruderId: 2, formulaId: 3, sessionId: 8, journal() {} };
}

test('only exact waiting preparations from assigned runs can be activated', () => {
  for (const runId of ['RUN-12', 'RUN-13', 'RUN-17']) {
    assert.deepEqual(requireBinding(binding(runId)), { extruderId: 2, source: { formulaId: 3 } });
  }
  for (const change of [b => { b.runId = 'RUN-04'; }, b => { b.queue.status = 'ACTIVA'; },
    b => { b.queue.extruder_id = 99; }, b => { b.queue.formula_id = 99; },
    b => { b.queue.shift_session_id = 99; }, b => { b.queue.process_preparation_id = null; },
    b => { b.queue.consumption_order_qr_id = ''; }, b => { b.journal = null; }]) {
    const value = binding(); change(value);
    assert.throws(() => requireBinding(value), { code: 'INDUSTRIAL_PREPARED_QUEUE_BINDING_INVALID' });
  }
});
