'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertBefore, assertAfter, assertPayload } = require('./run07-queue-activation-ui.v1.cjs');

function fixture() {
  const queue = { id: 3, extruder_id: 2, formula_id: 8, shift_session_id: 4, process_preparation_id: 6,
    consumption_order_qr_id: 'TEST_ONLY_SOURCE', status: 'EN_ESPERA', allowed_actions: ['SWITCH_QUEUE'],
    actionContract: { verified: true, route: 'POST /queue/switch', allowedAction: 'SWITCH_QUEUE',
      policyVersion: 'extrusion-queue-switch-v1', shiftSessionId: 4 } };
  return { queue, scenario: { extruderId: 2, source: { formulaId: 8 } }, session: 4,
    groups: [{ machine: { id: 2 }, active: null, waiting: [queue], paused: [] }], trace: { traceability_events: [] } };
}

test('requires the exact backend capability and no existing active queue', () => {
  const f = fixture();
  assert.equal(assertBefore(f.groups, f.queue, f.scenario, f.session, f.trace).id, 3);
  f.groups[0].active = { id: 9 };
  assert.throws(() => assertBefore(f.groups, f.queue, f.scenario, f.session, f.trace));
  f.groups[0].active = null;
  f.queue.actionContract.shiftSessionId = 5;
  assert.throws(() => assertBefore(f.groups, f.queue, f.scenario, f.session, f.trace));
  f.queue.actionContract.shiftSessionId = 4;
  f.trace.traceability_events.push({ event_type: 'MEZCLA_CARGADA_EXTRUSORA' });
  assert.throws(() => assertBefore(f.groups, f.queue, f.scenario, f.session, f.trace));
});

test('requires unique source activation and matching persisted event', () => {
  const f = fixture();
  f.queue.status = 'ACTIVA';
  f.groups[0].waiting = [];
  f.groups[0].active = f.queue;
  const event = { id: 22, event_type: 'MEZCLA_CARGADA_EXTRUSORA', entity_type: 'ExtruderQueue', entity_id: '3',
    metadata: { queue_id: 3, extruder_id: 2, shift_session_id: 4, formula_id: 8, process_preparation_id: 6,
      mixture_qr: 'TEST_ONLY_SOURCE', source: 'ACTIVACION_MANUAL' } };
  f.trace.traceability_events.push(event);
  assert.equal(assertAfter(f.groups, f.queue, f.scenario, f.session, f.trace).eventId, 22);
  f.trace.traceability_events.push(event);
  assert.throws(() => assertAfter(f.groups, f.queue, f.scenario, f.session, f.trace));
});

test('rejects purge, displacement and non-source payloads', () => {
  const { queue } = fixture();
  const payload = { queue_id: 3, scrap_items: [], shift_code: 'TURNO_1' };
  assert.doesNotThrow(() => assertPayload(payload, queue, 'TURNO_1'));
  for (const change of [{ queue_id: 9 }, { purge_weight_kg: 1 }, { scrap_items: [{}] }, { shift_code: 'TURNO_2' }]) {
    assert.throws(() => assertPayload({ ...payload, ...change }, queue, 'TURNO_1'));
  }
});
