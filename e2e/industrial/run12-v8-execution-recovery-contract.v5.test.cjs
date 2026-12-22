'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-execution-recovery-contract.v5.cjs');
const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  bindingSha256: '64203bf66b284b45ef9d35296152af3ce6bff0bd3fbb565c9841b8f4cbaa7029',
  v7RecoverySha256: '277a5d9a56ece04e02f7689c3cd45ab1625988f60202ee43f7d0cd5b60af86b2',
  v3ExecutionSha256: 'e41d2b5a086421c76d21af8369d19a6effe8a7e86e2c87bf28994fedd4edf7d5',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894' };
function events() { return [
  { event: 'RUN12_V8_EXECUTION_V4_PREFLIGHT', runId: 'RUN-12',
    target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app', owner: 'traceflow_test_disposable_migrator',
      marker: 'traceflow-qa-industrial-disposable-v1', instanceId: expected.instanceId },
    v8ChainSha256: expected.v8ChainSha256, bindingSha256: expected.bindingSha256,
    v7RecoverySha256: expected.v7RecoverySha256, previousExecutionV3Sha256: expected.v3ExecutionSha256,
    namespace: expected.namespace, queueId: 7, rackId: 5, rackQr: 'EXT-000000054', actorUserId: 20, shiftSessionId: 3, guards: 60,
    before: { shift: { id: 3, status: 'ABIERTO' }, queueGroups: [{ machine: { id: 5 }, active: { id: 7,
      status: 'ACTIVA', container_remaining_quantity_kg: 500 } }], balance: { remaining_mixture_kg: 500,
      production_entries: [] }, logs: [] } },
  { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS', queueId: 7, ptiProductId: 58,
    pieces: 100, netWeightKg: 90, estimatedScrapWeightKg: 10, rackQrCodes: ['EXT-000000054'] },
  { event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_INGRESS', queueId: 7,
    productionEntryIds: [5], scrapId: 4, goodKg: 90, estimatedScrapKg: 10, remainingKg: 400, rackIds: [5] },
  { event: 'RUN12_V8_EXECUTION_V4_INCOMPLETE_NO_RETRY', code: 'RUN12_V8_EXECUTION_CONTRACT_INVALID', blockedWrites: [] },
  { event: 'RUN12_V8_EXECUTION_V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
    v8ChainSha256: expected.v8ChainSha256 },
]; }
test('v5 accepts only the sealed one-ingress persisted PARTIAL journal', () => {
  const proof = contract.verifyV4PartialEvents(events(), expected);
  assert.equal(proof.outcome, 'PARTIAL');
  assert.equal(proof.productionEntryId, 5);
  for (const alter of [
    rows => { rows[1].pieces = 101; },
    rows => { rows[2].remainingKg = 399; },
    rows => { rows[3].blockedWrites.push({ method: 'POST', pathname: '/api/other' }); },
    rows => { rows[4].guards = 59; },
    rows => { rows.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS' }); },
  ]) { const changed = structuredClone(events()); alter(changed); assert.throws(() => contract.verifyV4PartialEvents(changed, expected)); }
});
