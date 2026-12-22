'use strict';
const crypto = require('node:crypto');
const REVIEWED_SHA256 = '769df3a478155c3b60ed94830fa8aa521a6266036fa297feadaf3086ba0b119d';
function check(ok) { if (!ok) throw Object.assign(new Error('RUN-09 reconciliation refused: journal or persisted state differs from reviewed scope.'), { code: 'RUN09_RECONCILIATION_BLOCKED' }); }
function assertRackJournal(raw, binding, instanceId, chainSha256) {
  check(typeof raw === 'string' && crypto.createHash('sha256').update(raw).digest('hex') === REVIEWED_SHA256);
  const e = raw.trim().split(/\r?\n/).map(JSON.parse);
  check(e.length === 8 && e[0].event === 'RUN_RETRY_STARTED' && e[0].namespace === binding.namespace &&
    e[0].instanceId === instanceId && e[0].chainSha256 === chainSha256 && e[0].guards === 60);
  for (let i = 0; i < 2; i++) {
    const [armed, response, verified] = e.slice(1 + i * 3, 4 + i * 3);
    check(armed.event === 'UI_DISPATCH_ARMED' && armed.route === '/api/extrusion/racks' &&
      response.event === 'UI_RESPONSE' && response.route === armed.route && [200, 201].includes(response.status) &&
      verified.event === 'RACK_CREATED_VERIFIED' && Number(verified.rackId) > 0 && verified.qrCode === binding.tokens[i].code);
  }
  check(e[7].event === 'UI_DISPATCH_ARMED' && e[7].route === '/api/extrusion/rack/scan');
  const racks = [e[3], e[6]].map(r => ({ id: Number(r.rackId), qrCode: r.qrCode }));
  check(racks[0].id !== racks[1].id);
  return { sha256: REVIEWED_SHA256, racks };
}
function assertEntries(entries, racks, binding) {
  check(Array.isArray(entries) && entries.length === 2 && new Set(entries.map(e => Number(e.id))).size === 2);
  for (const rack of racks) {
    const rows = entries.filter(e => Number(e.rack_id) === rack.id), e = rows[0];
    check(rows.length === 1 && Number(e.id) > 0 && Number(e.queue_id) === Number(binding.queueId) &&
      Number(e.shift_session_id) === Number(binding.shiftSessionId) && Number(e.extruder_id) === Number(binding.extruderId) &&
      Number(e.pti_product_id) === Number(binding.ptiProductId) && e.mixture_qr === binding.mixtureQr &&
      Number(e.pieces) === 100 && Number(e.net_weight_kg) === 90 && e.voided_at == null &&
      String(e.notes || '').includes(binding.namespace) && String(e.notes || '').includes('TEST_ONLY'));
  }
  return true;
}
function assertNotPersisted({ entries, racks, scans, balance, queues }, prior, binding) {
  check(Array.isArray(entries) && entries.length === 0 && Number(balance?.batch_size_kg) === 250 &&
    Number(balance?.good_output_kg) === 0 && Number(balance?.total_scrap_kg) === 0 && Number(balance?.remaining_mixture_kg) === 250);
  const group = queues.filter(g => Number(g.machine?.id) === Number(binding.extruderId));
  check(group.length === 1 && Number(group[0].active?.id) === Number(binding.queueId) && group[0].active.status === 'ACTIVA' &&
    group[0].active.consumption_order_qr_id === binding.mixtureQr);
  for (const r of prior.racks) {
    const matches = racks.filter(x => Number(x.id) === r.id && x.qr_code === r.qrCode);
    const trace = scans.filter(s => s.scanned_code === r.qrCode);
    check(matches.length === 1 && Number(matches[0].current_quantity) === 0 && matches[0].custody_shift_session_id == null &&
      trace.length === 1 && Array.isArray(trace[0].traceability_events) &&
      !trace[0].traceability_events.some(e => e.event_type === 'PRODUCCION_EXTRUSION'));
  }
  return true;
}
function sealDocument(document) { return { ...document, sha256: crypto.createHash('sha256').update(JSON.stringify(document)).digest('hex') }; }
function verifyNegativeSeal(seal, expected) {
  const { sha256, ...document } = seal || {};
  check(document.format === 'traceflow-run09-rack-negative-reconciliation-v1' && document.status === 'SCAN_NOT_PERSISTED' &&
    document.readOnly === true && document.guards === 60 && document.priorJournalSha256 === REVIEWED_SHA256 &&
    Object.entries(expected).every(([k, v]) => JSON.stringify(document[k]) === JSON.stringify(v)) && sealDocument(document).sha256 === sha256);
  return document;
}
module.exports = { REVIEWED_SHA256, assertRackJournal, assertEntries, assertNotPersisted, sealDocument, verifyNegativeSeal, check };
