'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-execution-recovery-contract.v4.cjs');
const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  bindingSha256: '64203bf66b284b45ef9d35296152af3ce6bff0bd3fbb565c9841b8f4cbaa7029',
  v7RecoverySha256: '277a5d9a56ece04e02f7689c3cd45ab1625988f60202ee43f7d0cd5b60af86b2',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894' };
function events() { return [
  { event: 'RUN12_V8_EXECUTION_V3_PREFLIGHT', runId: 'RUN-12',
    target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
      owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1',
      instanceId: expected.instanceId }, v8ChainSha256: expected.v8ChainSha256, bindingSha256: expected.bindingSha256,
    v7RecoverySha256: expected.v7RecoverySha256, namespace: expected.namespace, queueId: 7, rackId: 5,
    rackQr: 'EXT-000000054', guards: 60,
    before: { shift: { id: 3, status: 'ABIERTO', is_expired: false, handoff_ready_at: null },
      queueGroups: [{ machine: { id: 5 }, active: { id: 7, status: 'ACTIVA', container_remaining_quantity_kg: 500 } }],
      balance: { batch_size_kg: 500, good_output_kg: 0, total_scrap_kg: 0,
        remaining_mixture_kg: 500, production_entries: [], scrap_logs: [] }, logs: [],
      racks: [{ id: 5, qr_code: 'EXT-000000054', status: 'VACIO', current_quantity: 0, max_capacity: 100 }] } },
  { event: 'RUN12_V8_EXECUTION_V3_INCOMPLETE_NO_RETRY', code: 'FAILED', blockedWrites: [] },
  { event: 'RUN12_V8_EXECUTION_V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
    v8ChainSha256: expected.v8ChainSha256 },
]; }
test('v4 resumes only from the sealed V3 failure before any ingress dispatch', () => {
  assert.equal(contract.verifyV3FailureEvents(events(), expected).dispatchCount, 0);
  for (const alter of [
    rows => { rows[0].before.balance.remaining_mixture_kg = 400; },
    rows => { rows[0].target.database = 'other_database'; },
    rows => { rows[1].blockedWrites.push({ method: 'POST', pathname: '/api/extrusion/rack/scan' }); },
    rows => { rows[2].guards = 59; },
    rows => { rows.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS' }); },
  ]) { const changed = structuredClone(events()); alter(changed); assert.throws(() => contract.verifyV3FailureEvents(changed, expected)); }
});
test('v3 execution journal and sidecar hash are immutable', () => {
  assert.throws(() => contract.verifyV3FailureJournal({ raw: Buffer.from('changed'),
    sidecar: contract.V3_EXECUTION_SHA256, expected }));
});
