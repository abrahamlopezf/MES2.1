'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecoveryBinding } = require('./run12-v8-recovery-binding.v4.cjs');
const execution = require('./run12-v8-execution-contract.v2.cjs');
const recovery = require('./run12-v8-recovery-contract.v4.cjs');

const expectedInstanceId = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const plan = { runId: 'RUN-12', executionKey: 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  fixtureNamespace: 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894',
  catalogNamespace: 'TEST_ONLY:TF-RUN-12-V8-CATALOG', extruderId: 5,
  source: { formulaId: 34, formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-D8142AE7D97A',
    ptiProductId: 58, ptiCode: 'PTI-TEST-58' }, references: { materialIds: [1923, 1924, 1925, 1926, 1927, 1928] } };
const chain = { fileSha256: '4'.repeat(64), parent: { fileSha256: '3'.repeat(64) },
  document: { version: 8, status: 'SEALED', target: { instanceId: expectedInstanceId } } };
const v3Proof = { sha256: recovery.V3_JOURNAL_SHA256, qr: { containerQr: 'EXT-000000053', rackQr: 'EXT-000000054' } };
const v2 = { sha256: recovery.V2_JOURNAL_SHA256 };
const prior = { prepSha256: 'a'.repeat(64), recoveryV1Sha256: 'b'.repeat(64), odcUuid: 'odc-1',
  childQrs: { 1923: 'A-SN1', 1924: 'B-SN1', 1925: 'C-SN1', 1926: 'D-SN1', 1927: 'E-SN1', 1928: 'F-SN1' } };
const args = { plan, chain, v3Proof, v2, prior, expectedInstanceId,
  session: { id: 3, shift_code: 'TURNO_1' }, actorUserId: 20,
  queue: { id: 7, process_preparation_id: 900 },
  approval: { actorUserId: 20, approverUserId: 21, approverRole: 'ADMIN_GENERAL',
    approvalId: 'approval-1', approvedAt: '2026-12-16T00:29:59.865Z' },
  containerQr: 'EXT-000000053', trace: { traceable_item: { id: 700, metadata: { preparation_id: 900 } } },
  rack: { id: 90, qr_code: 'EXT-000000054' } };

test('recovery binding includes exact V8 identifiers and verifies against the execution contract', () => {
  const binding = createRecoveryBinding(args);
  assert.equal(binding.extruderId, 5);
  assert.equal(binding.formulaId, 34);
  assert.equal(binding.ptiProductId, 58);
  assert.equal(binding.sourceCheckpoint.recoveryV3Sha256, recovery.V3_JOURNAL_SHA256);
  assert.equal(execution.assertBinding({ binding, chain, plan, expectedInstanceId }), execution.CONTRACT);
});

test('recovery binding refuses missing traceability, altered queue identity, or shared approval', () => {
  assert.throws(() => createRecoveryBinding({ ...args, trace: null }));
  assert.throws(() => createRecoveryBinding({ ...args, queue: { ...args.queue, id: 8 } }));
  assert.throws(() => createRecoveryBinding({ ...args,
    approval: { ...args.approval, approverUserId: args.actorUserId } }));
});
