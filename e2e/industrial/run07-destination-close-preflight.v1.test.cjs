'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CONTRACT, assessDestinationClose } = require('./run07-destination-close-preflight.v1.cjs');

function fixture() {
  return {
    binding: { references: { activeQueue: { id: 1, qr: 'SOURCE' }, waitingQueue: { id: 2, qr: 'TARGET' },
      targetFormula: { id: 3, ptiProductId: 4 }, extruderId: 2, shiftSessionId: 5 } },
    queues: [{ id: 1, consumption_order_qr_id: 'SOURCE', status: 'CANCELADA' },
      { id: 2, consumption_order_qr_id: 'TARGET', status: 'ACTIVA', formula_id: 3, extruder_id: 2, shift_session_id: 5 }],
    targetBalance: { remaining_mixture_kg: 237.5, good_output_kg: 0 },
    targetPti: { id: 4, net_unit_weight_kg: 0.9 },
    scrapLogs: [{ id: 6, transition_id: 7, from_mixture_qr_id: 'SOURCE', to_mixture_qr_id: 'TARGET',
      category: 'MEZCLA_NUEVA', estimated_weight_kg: 12.5, actual_weight_kg: null }],
  };
}

test('physical contract reconciles while UI completion remains blocked', () => {
  const result = assessDestinationClose(fixture());
  assert.equal(CONTRACT.pieces * CONTRACT.unitKg + CONTRACT.operationalScrapKg, CONTRACT.incomingKg);
  assert.deepEqual(CONTRACT.rackPieces, [100, 100, 50]);
  assert.equal(result.status, 'BLOCKED');
  assert.deepEqual(result.pendingScrapIds, [6]);
  assert.ok(result.blockers.includes('PENDING_TRANSITION_SCRAP_REQUIRES_SHIFT_RECONCILIATION'));
});

test('uncommitted switch, wrong shift, changed unit and missing transition fail closed', () => {
  for (const mutate of [x => { x.queues[1].status = 'EN_ESPERA'; },
    x => { x.queues[1].shift_session_id = 9; }, x => { x.targetPti.net_unit_weight_kg = 1; },
    x => { x.scrapLogs = []; }, x => { x.targetBalance.good_output_kg = 1; }]) {
    const data = fixture(); mutate(data);
    assert.throws(() => assessDestinationClose(data), { code: 'RUN07_CLOSE_PROOF_INVALID' });
  }
});

test('weighed transition alone does not make estimated ingress auto-complete', () => {
  const data = fixture(); data.scrapLogs[0].actual_weight_kg = 12.5;
  const result = assessDestinationClose(data);
  assert.deepEqual(result.pendingScrapIds, []);
  assert.deepEqual(result.blockers, ['UI_INGRESS_ESTIMATED_SCRAP_PREVENTS_AUTOMATIC_COMPLETION']);
});
