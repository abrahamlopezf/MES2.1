'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-recovery-contract.v7.cjs');

const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  v6ChainSha256: '33c11b7b7836c7bf266a685d03ffdf434bc5792097427ca032e4f9ff68293202',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  operationKey: 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-C82BF86F-C3CF-4A0C-BDDE-B005D766B71C',
  v4Sha256: '27f7980b44233e73d8321855fd7d070f7fdefbfae79c2c2266a4038c86df3255' };
const target = { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1',
  instanceId: expected.instanceId };
function events() { return [
  { event: 'RECOVERY_V6_PREFLIGHT', runId: 'RUN-12', namespace: expected.namespace,
    executionKey: expected.operationKey, catalogNamespace: expected.catalogNamespace, target,
    v8ChainSha256: expected.v8ChainSha256, v6ChainSha256: expected.v6ChainSha256,
    previousRecoveryV4Sha256: expected.v4Sha256, queueId: 7, activationTraceEventId: 187,
    actorUserId: 20, shiftSessionId: 3, rackQr: 'EXT-000000054', guards: 60 },
  { event: 'RECOVERY_V6_ACTIVE_STATE_VERIFIED', queueId: 7, status: 'ACTIVA', remainingKg: 500,
    productionEntries: 0, scrapLogs: 0, activationTraceEventId: 187, rackQr: 'EXT-000000054',
    rackUnassigned: true, guards: 60 },
  { event: 'RECOVERY_V6_PRIOR_ACTIVATION_COUNTER_DISCREPANCY', sourceJournal: 'run-12-v8.recovery.v4.jsonl',
    sourceJournalSha256: expected.v4Sha256, reportedActivationRequests: 0, observedActivationDispatches: 1,
    observedActivationReadbacks: 1, persistedTraceEventId: 187, reconciledByReadOnlyV5State: true },
  { event: 'RECOVERY_V6_INCOMPLETE_NO_RETRY', code: 'FAILED', rackRequestContextCount: 0, blockedWrites: [] },
  { event: 'V6_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: expected.v8ChainSha256 },
]; }
test('v7 accepts only the sealed V6 failure before rack dispatch', () => {
  const proof = contract.verifyV6Events(events(), expected);
  assert.equal(proof.rackCreationDispatched, false);
  for (const alter of [
    rows => { rows[1].remainingKg = 499; },
    rows => { rows[2].observedActivationDispatches = 0; },
    rows => { rows[3].rackRequestContextCount = 1; },
    rows => { rows[4].guards = 59; },
    rows => { rows.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_CREATE' }); },
  ]) { const changed = structuredClone(events()); alter(changed); assert.throws(() => contract.verifyV6Events(changed, expected)); }
});
test('v6 journal hash and sidecar are immutable', () => {
  assert.match(contract.V6_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.throws(() => contract.verifyV6Journal({ raw: Buffer.from('changed'),
    sidecar: contract.V6_JOURNAL_SHA256, expected }));
});
