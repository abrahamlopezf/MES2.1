'use strict';
const crypto = require('node:crypto');
const REVIEWED_SHA256 = '14fc70a0538514a1b71ea54e2a08fe59759c705ac104d214aae54d7a1e426328';
const REVIEWED_RECOVERY_V1_SHA256 = 'd3a5b64a6d00359c6203f67f209ee4aec8992de77f6ff2784d2b3699940ba628';
const hash = raw => crypto.createHash('sha256').update(raw).digest('hex');
function check(ok, code) {
  if (!ok) throw Object.assign(new Error('RUN-12 recovery refused: ' + code), { code });
}
function assertEvents(events, { namespace, executionKey, chainSha256, instanceId, materialIds }) {
  const expected = ['PREPARATION_STARTED', 'PREFLIGHT_VERIFIED',
    ...Array(2).fill(['QR_BATCH_DISPATCH_ARMED', 'QR_BATCH_RESPONSE', 'QR_BATCH_READBACK_VERIFIED']).flat(),
    ...Array(6).fill(['UI_WRITE_DISPATCH_ARMED', 'PERSISTED_READBACK_VERIFIED']).flat(),
    'ODC_CREATE_ARMED', 'ODC_TEST_NOTIFICATION_CAPTURE_VERIFIED', 'ODC_START_ARMED',
    ...Array(6).fill('ODC_SCAN_ARMED'), 'ODC_FULFILLED_VERIFIED',
    'PREPARATION_INCOMPLETE_NO_RETRY', 'POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === expected.length &&
    events.every((e, i) => e.event === expected[i] && (i >= events.length - 2 || e.runId === 'RUN-12')), 'RUN12_EVENT_SEQUENCE');
  const [start, pre] = events;
  check(start.executionKey === executionKey && start.chainFileSha256 === chainSha256 && start.guards === 60 &&
    pre.namespace === namespace && pre.executionKey === executionKey && pre.chainFileSha256 === chainSha256 &&
    pre.target?.database === 'sistema_enterprise_qa_industrial_disposable' && pre.target?.instanceId === instanceId &&
    pre.guards === 60 && Number(pre.supervisorUserId) > 0 && Number(pre.shiftSessionId) > 0 &&
    events.at(-1).guards === 60, 'RUN12_PREFLIGHT');
  const batches = [2, 5].map((index, n) => {
    const [a, response, verified] = events.slice(index, index + 3);
    const area = n ? 'EXTRUSION' : 'ALMACEN', quantity = n ? 1 : 6;
    const label = n ? 'mix container' : 'material inputs';
    check(a.namespace === namespace && a.area === area && a.quantity === quantity &&
      a.payload?.area_code === area && a.payload?.quantity === quantity &&
      a.payload?.notes === `[${namespace}] TEST_ONLY RUN-12 ${label}` &&
      response.status === 201 && Number(response.batchId) > 0 && response.batchId === verified.batchId &&
      Array.isArray(verified.codes) && verified.codes.length === quantity &&
      new Set(verified.codes).size === quantity, 'RUN12_BATCH');
    return { area, quantity, label, batchId: verified.batchId, codes: verified.codes };
  });
  check(batches[0].batchId !== batches[1].batchId && materialIds.length === 6 &&
    new Set(materialIds.map(Number)).size === 6, 'RUN12_SCOPE');
  const receipts = Array.from({ length: 6 }, (_, n) => {
    const [armed, verified] = events.slice(8 + n * 2, 10 + n * 2);
    check(armed.operation === 'RECEIPT' && verified.operation === 'RECEIPT' &&
      Number(armed.materialId) === Number(verified.materialId) && armed.qrCode === verified.qrCode &&
      armed.folio === verified.folio && armed.quantity === verified.quantity && Number(verified.lotId) > 0 &&
      Number(verified.unitId) > 0 && verified.quantity > 0 && batches[0].codes.includes(verified.qrCode) &&
      String(verified.folio).startsWith('TEST_ONLY-RUN-12-RECEIPT-') &&
      materialIds.map(Number).includes(Number(verified.materialId)), 'RUN12_RECEIPT');
    return verified;
  });
  check(new Set(receipts.map(r => r.materialId)).size === 6 && new Set(receipts.map(r => r.lotId)).size === 6 &&
    new Set(receipts.map(r => r.qrCode)).size === 6, 'RUN12_RECEIPT_DISTINCT');
  const [create, capture, startOrder, ...tail] = events.slice(20);
  const scans = tail.slice(0, 6), fulfilled = tail[6];
  check(create.materialIds?.length === 6 && receipts.every(r => create.materialIds.includes(r.materialId)) &&
    capture.namespace === namespace && capture.actorId === pre.supervisorUserId && capture.delivery === 'CAPTURED_TEST_ONLY' &&
    capture.recipientCount > 0 && /^[a-f0-9]{64}$/i.test(capture.recipientSetSha256) &&
    /^[a-f0-9-]{36}$/i.test(startOrder.uuid) && fulfilled.uuid === startOrder.uuid &&
    new Set(scans.map(s => s.lotId)).size === 6 &&
    scans.every(s => s.uuid === startOrder.uuid && receipts.some(r => r.lotId === s.lotId && r.qrCode === s.qr)) &&
    receipts.every(r => typeof fulfilled.childQrs?.[r.materialId] === 'string' && fulfilled.childQrs[r.materialId]) &&
    new Set(Object.values(fulfilled.childQrs)).size === 6, 'RUN12_ORDER');
  return { pre, batches, receipts, orderUuid: fulfilled.uuid, childQrs: fulfilled.childQrs };
}
function assertJournal(raw, sidecar, expected) {
  check(typeof raw === 'string' && hash(raw) === REVIEWED_SHA256 &&
    String(sidecar).trim().toLowerCase() === REVIEWED_SHA256, 'RUN12_JOURNAL_HASH');
  return assertEvents(raw.trim().split(/\r?\n/).map(JSON.parse), expected);
}
function assertV1RecoveryEvents(events, { namespace, instanceId, chainSha256, orderUuid }) {
  const expected = ['RECOVERY_PREFLIGHT', 'RECOVERY_LIVE_STATE_VERIFIED', 'RECOVERY_MIX_BEGIN',
    'RECOVERY_INCOMPLETE_NO_RETRY', 'POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === expected.length &&
    events.every((e, i) => e.event === expected[i]) &&
    !events.some(e => e.operation === 'MIX' || e.event === 'UI_WRITE_DISPATCH_ARMED'),
  'RUN12_V1_RECOVERY_SEQUENCE_OR_MIX_DISPATCH');
  const [pre, live, , incomplete, post] = events;
  check(pre.namespace === namespace && pre.instanceId === instanceId && pre.originalSha256 === REVIEWED_SHA256 &&
    pre.chainFileSha256 === chainSha256 && pre.guards === 60 &&
    live.orderUuid === orderUuid && live.receipts === 6 && Number(live.batchId) > 0 &&
    incomplete.code === 'FAILED' && post.guards === 60,
  'RUN12_V1_RECOVERY_BINDING');
  return { sha256: REVIEWED_RECOVERY_V1_SHA256, orderUuid, receipts: 6 };
}
function assertV1RecoveryJournal(raw, sidecar, expected) {
  check(typeof raw === 'string' && hash(raw) === REVIEWED_RECOVERY_V1_SHA256 &&
    String(sidecar).trim().toLowerCase() === REVIEWED_RECOVERY_V1_SHA256, 'RUN12_V1_RECOVERY_HASH');
  return assertV1RecoveryEvents(raw.trim().split(/\r?\n/).map(JSON.parse), expected);
}
module.exports = { REVIEWED_SHA256, REVIEWED_RECOVERY_V1_SHA256, assertJournal, assertEvents, hash,
  assertV1RecoveryEvents, assertV1RecoveryJournal };
