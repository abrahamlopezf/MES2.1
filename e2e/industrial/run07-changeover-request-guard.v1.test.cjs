'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateChangeoverRequest } = require('./run07-changeover-request-guard.v1.cjs');

const binding = { namespace: 'TEST_ONLY:RUN07', references: { waitingQueue: { id: 22 } },
  changeover: { measurements: { purgeWeightKg: 1.25, purgePercentage: 5, remnantWeightKg: 60, remainingMixDisposition: 'WIP' } } };
const body = { queue_id: 22, scrap_items: [], purge_percentage: 5, purge_weight_kg: 1.25,
  remnant_weight_kg: 60, remaining_mix_disposition: 'WIP', notes: 'TEST_ONLY:RUN07', shift_code: 'TURNO_1' };
function request(payload = body, method = 'POST', url = 'http://127.0.0.1:4001/api/extrusion/queue/switch') {
  return { method: () => method, url: () => url, postDataJSON: () => payload };
}
test('accept only the exact reviewed switch and shift', () => {
  assert.equal(validateChangeoverRequest(request(), binding, 'TURNO_1'), true);
});
test('reject wrong destination, altered measurements and additional operations before dispatch', () => {
  for (const [key, value] of Object.entries({ queue_id: 23, purge_percentage: 6, purge_weight_kg: 2,
    remnant_weight_kg: 59, remaining_mix_disposition: 'SCRAP_ESPECIAL', scrap_items: [{}], notes: 'other',
    shift_code: 'TURNO_2', prioritize_formula_id: 99, scrap_weight_kg: 1 })) {
    assert.throws(() => validateChangeoverRequest(request({ ...body, [key]: value }), binding, 'TURNO_1'));
  }
  for (const [method, url] of [['PATCH', 'http://127.0.0.1:4001/api/extrusion/queue/switch'],
    ['POST', 'http://127.0.0.1:4002/api/extrusion/queue/switch'],
    ['POST', 'http://127.0.0.1:4001/api/extrusion/queue/switch?x=1'],
    ['POST', 'http://127.0.0.1:4001/api/extrusion/scrap']]) {
    assert.throws(() => validateChangeoverRequest(request(body, method, url), binding, 'TURNO_1'));
  }
  assert.throws(() => validateChangeoverRequest(request(), binding));
});
