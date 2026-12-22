'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertEvents, assertJournal, assertV1RecoveryEvents, REVIEWED_SHA256 } = require('./run12-v6-recovery-proof.cjs');
function fixture() {
  const namespace = 'TEST_ONLY:TF-RUN-12-123', executionKey = '123', chainSha256 = 'abc';
  const instanceId = 'instance', materialIds = [1, 2, 3, 4, 5, 6];
  const expected = { namespace, executionKey, chainSha256, instanceId, materialIds };
  const events = [];
  const add = (event, data = {}) => events.push({ runId: 'RUN-12', event, ...data });
  add('PREPARATION_STARTED', { executionKey, chainFileSha256: chainSha256, guards: 60 });
  add('PREFLIGHT_VERIFIED', { namespace, executionKey, chainFileSha256: chainSha256,
    target: { database: 'sistema_enterprise_qa_industrial_disposable', instanceId },
    supervisorUserId: 10, shiftSessionId: 20, guards: 60 });
  for (const [i, area, quantity, label] of [[1, 'ALMACEN', 6, 'material inputs'], [2, 'EXTRUSION', 1, 'mix container']]) {
    add('QR_BATCH_DISPATCH_ARMED', { namespace, area, quantity,
      payload: { area_code: area, quantity, notes: `[${namespace}] TEST_ONLY RUN-12 ${label}` } });
    add('QR_BATCH_RESPONSE', { status: 201, batchId: i });
    add('QR_BATCH_READBACK_VERIFIED', { batchId: i, codes: Array.from({ length: quantity }, (_, j) => `QR${i}-${j}`) });
  }
  const receipts = materialIds.map((materialId, i) => ({ materialId, lotId: i + 30, qrCode: `QR1-${i}`,
    quantity: i + 1, unitId: 1, folio: `TEST_ONLY-RUN-12-RECEIPT-${i}` }));
  for (const r of receipts) {
    const { materialId, qrCode, quantity, folio } = r;
    add('UI_WRITE_DISPATCH_ARMED', { operation: 'RECEIPT', materialId, qrCode, quantity, folio });
    add('PERSISTED_READBACK_VERIFIED', { operation: 'RECEIPT', ...r });
  }
  const uuid = '12345678-1234-1234-1234-123456789abc';
  add('ODC_CREATE_ARMED', { materialIds });
  add('ODC_TEST_NOTIFICATION_CAPTURE_VERIFIED', { namespace, actorId: 10, recipientCount: 1,
    recipientSetSha256: 'a'.repeat(64), delivery: 'CAPTURED_TEST_ONLY' });
  add('ODC_START_ARMED', { uuid });
  for (const r of receipts) add('ODC_SCAN_ARMED', { uuid, lotId: r.lotId, qr: r.qrCode });
  add('ODC_FULFILLED_VERIFIED', { uuid, childQrs: Object.fromEntries(materialIds.map(i => [i, 'CHILD' + i])) });
  add('PREPARATION_INCOMPLETE_NO_RETRY');
  add('POST_GUARDS_AND_FINGERPRINT_VERIFIED', { guards: 60 });
  return { events, expected };
}
test('accepts only the exact pre-MIX checkpoint shape', () => {
  const { events, expected } = fixture();
  assert.equal(assertEvents(events, expected).receipts.length, 6);
  for (const change of [
    a => a.splice(10, 0, { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }),
    a => { a[9].lotId = a[11].lotId; },
    a => { a[1].target.instanceId = 'wrong'; },
    a => { a.at(-1).guards = 59; },
    a => { a[21].delivery = 'SENT'; }
  ]) {
    const copy = structuredClone(events);
    change(copy);
    assert.throws(() => assertEvents(copy, expected));
  }
});
test('rejects unreviewed journal and mismatched sidecar', () => {
  const { events, expected } = fixture();
  const raw = events.map(JSON.stringify).join('\n') + '\n';
  assert.throws(() => assertJournal(raw, 'a'.repeat(64), expected));
});
test('pins V1 recovery and proves it stopped before the mix POST dispatch', () => {
  const expected = { namespace: 'TEST_ONLY:TF-RUN-12-c82bf86f-c3cf-4a0c-bdde-b005d766b71c',
    instanceId: 'instance', chainSha256: 'b'.repeat(64), orderUuid: '2515823e-5707-43d9-afbc-2ba411b70090' };
  const events = [
    { event: 'RECOVERY_PREFLIGHT', namespace: expected.namespace, instanceId: expected.instanceId,
      originalSha256: REVIEWED_SHA256, chainFileSha256: expected.chainSha256, guards: 60 },
    { event: 'RECOVERY_LIVE_STATE_VERIFIED', orderUuid: expected.orderUuid, receipts: 6, batchId: 21 },
    { event: 'RECOVERY_MIX_BEGIN' },
    { event: 'RECOVERY_INCOMPLETE_NO_RETRY', code: 'FAILED' },
    { event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 }
  ];
  assert.equal(assertV1RecoveryEvents(events, expected).receipts, 6);
  assert.throws(() => assertV1RecoveryEvents([...events.slice(0, 2),
    { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }, ...events.slice(2)], expected));
  assert.throws(() => assertV1RecoveryEvents(events.map((e, i) => i === 1 ? { ...e, receipts: 5 } : e), expected));
});
