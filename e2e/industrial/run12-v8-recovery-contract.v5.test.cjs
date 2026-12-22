'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-recovery-contract.v5.cjs');

const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763' },
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  v6ChainSha256: '33c11b7b7836c7bf266a685d03ffdf434bc5792097427ca032e4f9ff68293202',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  operationKey: 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-C82BF86F-C3CF-4A0C-BDDE-B005D766B71C',
  v2Sha256: '0714f91a0dcfa2991d1653bff2471455205af574ffc1e70356a360b43233f313',
  containerQr: 'EXT-000000053', extruderId: 5, formulaId: 34, ptiProductId: 58,
  actorUserId: 20, shiftSessionId: 3 };

function priorEvents() {
  return [
    { event: 'RECOVERY_V4_PREFLIGHT', runId: 'RUN-12', instanceId: expected.instanceId,
      v8ChainSha256: expected.v8ChainSha256, v6ChainSha256: expected.v6ChainSha256,
      namespace: expected.namespace, executionKey: expected.operationKey, catalogNamespace: expected.catalogNamespace,
      previousRecoveryV2Sha256: expected.v2Sha256, previousRecoveryV3Sha256: contract.V3_JOURNAL_SHA256,
      queueId: 7, formulaId: 34, ptiProductId: 58, actorUserId: 20, shiftSessionId: 3, guards: 60 },
    { event: 'RECOVERY_V4_LIVE_STATE_VERIFIED', queueId: 7, status: 'EN_ESPERA', remainingKg: 500,
      genealogyParents: 6, rackQr: 'EXT-000000054', rackUnassigned: true, shiftCode: 'TURNO_1', guards: 60 },
    { event: 'QUEUE_ACTIVATION_DISPATCH_ARMED', operation: 'QUEUE_ACTIVATION', queueId: 7,
      extruderId: 5, qrCode: expected.containerQr, sessionId: 3 },
    { event: 'QUEUE_ACTIVATION_READBACK_VERIFIED', operation: 'QUEUE_ACTIVATION', queueId: 7,
      extruderId: 5, qrCode: expected.containerQr, sessionId: 3, eventId: 187 },
    { event: 'RECOVERY_V4_INCOMPLETE_NO_RETRY', code: 'RUN12_V8_RECOVERY_V4_GATE', activationRequests: 0,
      rackRequests: 0, blockedWrites: [] },
    { event: 'V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
      v8ChainSha256: expected.v8ChainSha256, activationRequests: 0, rackRequests: 0 },
  ];
}

test('v4 recovery can continue only from its exact single-activation journal', () => {
  const proof = contract.verifyV4Events(priorEvents(), expected);
  assert.equal(proof.queueId, 7);
  assert.equal(proof.activationEventId, 187);
  assert.equal(proof.observedActivationDispatches, 1);
  assert.equal(proof.observedActivationReadbacks, 1);
  assert.equal(proof.activationCounterDiscrepancy, true);
  for (const alter of [
    events => { events[3].eventId = 188; },
    events => { events[3].queueId = 8; },
    events => { events[4].rackRequests = 1; },
    events => { events[3].event = 'QUEUE_ACTIVATION_DISPATCH_ARMED'; },
    events => { events[5].guards = 59; },
    events => { events.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }); },
  ]) {
    const changed = structuredClone(priorEvents()); alter(changed);
    assert.throws(() => contract.verifyV4Events(changed, expected));
  }
});

test('active queue and mass balance must remain exact before rack continuation', () => {
  const groups = [{ machine: { id: 5 }, active: { id: 7, status: 'ACTIVA', extruder_id: 5,
    formula_id: 34, output_pti_product_id: 58, shift_session_id: 3, process_preparation_id: 900,
    consumption_order_qr_id: expected.containerQr }, waiting: [], paused: [] }];
  const binding = { extruderId: 5, queueId: 7, formulaId: 34, ptiProductId: 58,
    shiftSessionId: 3, containerQr: expected.containerQr };
  const active = contract.assertSingleActiveQueue(groups, binding);
  assert.equal(Number(active.row.id), 7);
  const balance = { batch_size_kg: 500, remaining_mixture_kg: 500, good_output_kg: 0,
    total_scrap_kg: 0, actual_scrap_kg: 0, production_entries: [], scrap_logs: [] };
  assert.equal(contract.assertActiveMixBalance({ queue: active.row, balance, expected: binding }), true);
  const changed = structuredClone(balance); changed.remaining_mixture_kg = 499;
  assert.throws(() => contract.assertActiveMixBalance({ queue: active.row, balance: changed, expected: binding }));
  const anotherActive = structuredClone(groups); anotherActive[0].active.id = 8;
  assert.throws(() => contract.assertSingleActiveQueue(anotherActive, binding));
});

test('only the immutable V4 file hash can authorize continuation', () => {
  assert.match(contract.V4_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.throws(() => contract.verifyV4Journal({ raw: Buffer.from('changed'), sidecar: contract.V4_JOURNAL_SHA256, expected }));
});
