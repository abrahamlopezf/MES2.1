'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./run12-v8-recovery-contract.v6.cjs');

const expected = { instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763',
  v8ChainSha256: '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3',
  v6ChainSha256: '33c11b7b7836c7bf266a685d03ffdf434bc5792097427ca032e4f9ff68293202',
  namespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  operationKey: 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-C82BF86F-C3CF-4A0C-BDDE-B005D766B71C',
  v2Sha256: '0714f91a0dcfa2991d1653bff2471455205af574ffc1e70356a360b43233f313',
  v3Sha256: '3d65a9dc1296d84f75e1fe08b4ec3d6e0173a86c49c9acadee5c6f93f4deab69',
  v4Sha256: '27f7980b44233e73d8321855fd7d070f7fdefbfae79c2c2266a4038c86df3255',
  formulaId: 34, ptiProductId: 58, activationEventId: 187, actorUserId: 20, shiftSessionId: 3,
  rackQr: 'EXT-000000054' };
const target = { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1',
  instanceId: expected.instanceId };

function events() {
  return [
    { event: 'RECOVERY_V5_PREFLIGHT', runId: 'RUN-12', target,
      v8ChainSha256: expected.v8ChainSha256, v6ChainSha256: expected.v6ChainSha256,
      namespace: expected.namespace, executionKey: expected.operationKey, catalogNamespace: expected.catalogNamespace,
      previousRecoveryV2Sha256: expected.v2Sha256, previousRecoveryV3Sha256: expected.v3Sha256,
      previousRecoveryV4Sha256: expected.v4Sha256, queueId: 7, formulaId: 34, ptiProductId: 58,
      activationTraceEventId: 187, actorUserId: 20, shiftSessionId: 3, guards: 60 },
    { event: 'RECOVERY_V5_ACTIVE_STATE_VERIFIED', queueId: 7, status: 'ACTIVA', remainingKg: 500,
      productionEntries: 0, scrapLogs: 0, activationTraceEventId: 187, childTraceCount: 6,
      rackQr: 'EXT-000000054', rackUnassigned: true, guards: 60 },
    { event: 'RECOVERY_V5_INCOMPLETE_NO_RETRY', code: 'FAILED', rackRequestContextCount: 0, blockedWrites: [] },
    { event: 'V5_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: expected.v8ChainSha256 },
  ];
}

test('v5 continuation is accepted only for the exact active queue with no rack write', () => {
  const proof = contract.verifyV5Events(events(), expected);
  assert.equal(proof.queueId, 7);
  assert.equal(proof.activationEventId, 187);
  for (const alter of [
    rows => { rows[0].target.database = 'other_database'; },
    rows => { rows[1].remainingKg = 499; },
    rows => { rows[1].rackUnassigned = false; },
    rows => { rows[2].rackRequestContextCount = 1; },
    rows => { rows[3].guards = 59; },
  ]) {
    const changed = structuredClone(events()); alter(changed);
    assert.throws(() => contract.verifyV5Events(changed, expected));
  }
});

test('v5 artifact hash is immutable', () => {
  assert.match(contract.V5_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.throws(() => contract.verifyV5Journal({ raw: Buffer.from('different'), sidecar: contract.V5_JOURNAL_SHA256, expected }));
});
