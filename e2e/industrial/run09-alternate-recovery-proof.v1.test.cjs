'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRun09RecoveryJournal } = require('./run09-alternate-recovery-proof.v1.cjs');

const namespace = 'TEST_ONLY:TF-RUN-09-11111111-1111-4111-8111-111111111111';
const materialIds = [1, 2, 3, 4, 5, 6], instanceId = 'instance', chainSha256 = 'chain';
function journal() {
  const events = [{ event: 'PREFLIGHT_VERIFIED', namespace, instanceId, chainSha256, guards: 60 }];
  for (const [index, [area, quantity, label]] of [
    ['ALMACEN', 6, 'material inputs'], ['EXTRUSION', 2, 'mix containers'], ['EXTRUSION', 2, 'drain racks'],
  ].entries()) {
    const batchId = index + 10, codes = Array.from({ length: quantity }, (_, i) => `QR-${index}-${i}`);
    events.push({ event: 'QR_BATCH_DISPATCH_ARMED', runId: 'RUN-09', namespace, area, quantity,
      payload: { quantity, notes: `[${namespace}] TEST_ONLY RUN-09 ${label}` } },
    { event: 'QR_BATCH_RESPONSE', status: 201, batchId },
    { event: 'QR_BATCH_READBACK_VERIFIED', runId: 'RUN-09', batchId, codes });
  }
  for (const materialId of materialIds) {
    const qrCode = `QR-0-${materialId - 1}`, lotId = materialId + 100;
    events.push({ event: 'RECEIPT_DISPATCH_ARMED', materialId, qrCode, quantity: 10 },
      { event: 'RECEIPT_VERIFIED', materialId, lotId, qrCode, quantity: 10 });
  }
  const uuid = '22222222-2222-4222-8222-222222222222';
  events.push({ event: 'ODC_CREATE_ARMED' }, { event: 'ODC_TEST_NOTIFICATION_CAPTURE_VERIFIED' }, { event: 'ODC_START_ARMED', uuid });
  for (const id of materialIds) events.push({ event: 'ODC_SCAN_ARMED', uuid, lotId: id + 100, qr: `QR-0-${id - 1}` });
  events.push({ event: 'ODC_FULFILLED_VERIFIED', uuid, childQrs: Object.fromEntries(materialIds.map(id => [id, `WIP-${id}`])) });
  return events;
}
const options = { namespace, instanceId, chainSha256, materialIds };
test('accepts only the complete pre-mix checkpoint', () => {
  const proof = assertRun09RecoveryJournal(journal(), options);
  assert.equal(proof.receipts.length, 6);
  assert.deepEqual(proof.batches.map(b => b.label), ['material inputs', 'mix containers', 'drain racks']);
});
test('refuses uncertain dispatch, changed scope and incomplete proof', () => {
  for (const mutate of [
    e => e.splice(1, 0, { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }),
    e => { e[1].payload.notes += ' changed'; },
    e => { e.find(x => x.event === 'RECEIPT_VERIFIED').qrCode = 'OTHER'; },
    e => { e.at(-1).childQrs[1] = e.at(-1).childQrs[2]; },
    e => e.pop(),
  ]) {
    const events = journal(); mutate(events);
    assert.throws(() => assertRun09RecoveryJournal(events, options));
  }
});
