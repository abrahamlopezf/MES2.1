'use strict';

// Recovery is allowed only before any mix dispatch was armed. No write occurs
// in this verifier. The caller must also independently read back live state.
function assertRun09RecoveryJournal(events, { namespace, instanceId, chainSha256, materialIds }) {
  const check = (ok, code) => { if (!ok) throw Object.assign(new Error(`RUN-09 recovery refused: ${code}`), { code }); };
  check(Array.isArray(events) && events[0]?.event === 'PREFLIGHT_VERIFIED' && events[0].namespace === namespace &&
    events[0].instanceId === instanceId && events[0].chainSha256 === chainSha256 && events[0].guards === 60 &&
    events.at(-1)?.event === 'ODC_FULFILLED_VERIFIED', 'RECOVERY_JOURNAL_INVALID');
  check(!events.some(e => e.operation === 'MIX' || /MIX|ACTIVATION|SOURCE_VERIFIED/.test(String(e.event))), 'MIX_ALREADY_ARMED');
  const receipts = events.filter(e => e.event === 'RECEIPT_VERIFIED');
  check(receipts.length === 6 && new Set(receipts.map(r => Number(r.materialId))).size === 6 &&
    receipts.every(r => materialIds.map(Number).includes(Number(r.materialId)) && Number(r.lotId) > 0 &&
      Number(r.quantity) > 0 && typeof r.qrCode === 'string' && r.qrCode), 'RECEIPTS_INVALID');
  const batches = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i].event !== 'QR_BATCH_DISPATCH_ARMED') continue;
    const response = events[i + 1], verified = events[i + 2], armed = events[i];
    check(armed.runId === 'RUN-09' && armed.namespace === namespace && response?.event === 'QR_BATCH_RESPONSE' &&
      response.status === 201 && verified?.event === 'QR_BATCH_READBACK_VERIFIED' && verified.runId === 'RUN-09' &&
      Number(response.batchId) === Number(verified.batchId) && Array.isArray(verified.codes) &&
      verified.codes.length === Number(armed.quantity) && new Set(verified.codes).size === verified.codes.length,
    'BATCH_JOURNAL_INVALID');
    const labels = ['material inputs', 'mix containers', 'drain racks'];
    const label = labels[batches.length];
    check(armed.payload?.notes === `[${namespace}] TEST_ONLY RUN-09 ${label}` &&
      Number(armed.payload?.quantity) === Number(armed.quantity), 'BATCH_LABEL_INVALID');
    batches.push({ area: armed.area, quantity: Number(armed.quantity), label, batchId: Number(verified.batchId), codes: verified.codes });
  }
  check(batches.length === 3 && batches[0].area === 'ALMACEN' && batches[0].quantity === 6 &&
    batches[1].area === 'EXTRUSION' && batches[1].quantity === 2 && batches[2].area === 'EXTRUSION' &&
    batches[2].quantity === 2 && new Set(batches.map(b => b.batchId)).size === 3, 'BATCHES_INVALID');
  const last = events.at(-1), scans = events.filter(e => e.event === 'ODC_SCAN_ARMED');
  check(typeof last.uuid === 'string' && /^[a-f0-9-]{36}$/i.test(last.uuid) && scans.length === 6 &&
    scans.every(x => x.uuid === last.uuid && receipts.some(r => Number(r.lotId) === Number(x.lotId) && r.qrCode === x.qr)) &&
    new Set(scans.map(x => Number(x.lotId))).size === 6 && last.childQrs &&
    materialIds.every(id => typeof last.childQrs[id] === 'string' && last.childQrs[id]) &&
    receipts.every(r => batches[0].codes.includes(r.qrCode)) && new Set(Object.values(last.childQrs)).size === 6, 'ODC_JOURNAL_INVALID');
  return { receipts, batches, orderUuid: last.uuid, childQrs: last.childQrs };
}

module.exports = { assertRun09RecoveryJournal };
