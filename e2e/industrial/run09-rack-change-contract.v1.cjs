'use strict';
const crypto = require('node:crypto');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function check(value, code) {
  if (!value) throw Object.assign(new Error(`RUN-09 blocked: ${code}.`), { code });
}

function verifySource({ binding: b, evidence: e, expectedInstanceId }) {
  check(b?.format === 'traceflow-run09-rack-v1' && b.status === 'SOURCE_READBACK_VERIFIED' && b.testOnly === true &&
    UUID.test(String(b.executionKey || '')) && b.namespace === `TEST_ONLY:TF-RUN-09-${b.executionKey}` &&
    b.target?.database === TARGET_IDENTITY.database && b.target?.host === TARGET_IDENTITY.host &&
    Number(b.target?.port) === TARGET_IDENTITY.port && b.target?.marker === TARGET_IDENTITY.marker &&
    b.target?.instanceId === expectedInstanceId && UUID.test(String(expectedInstanceId || '')), 'BINDING_INVALID');
  check(e?.namespace === b.namespace && e.testOnly === true && e.transport === 'APPROVED_UI' && e.operation === 'EXTRUSION_MIX' &&
    Number(e.queueId) === Number(b.queueId) && e.mixtureQr === b.mixtureQr && hash(e) === b.sourceEvidenceSha256 &&
    [b.queueId, b.shiftSessionId, b.extruderId, b.ptiProductId, b.batchId].every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0) &&
    Array.isArray(b.tokens) && b.tokens.length === 2 && new Set(b.tokens.map((t) => t.code)).size === 2 &&
    b.tokens.every((t) => /^EXT-\d{9}$/.test(t.code) && Number.isSafeInteger(Number(t.id)) && Number(t.id) > 0), 'SOURCE_INVALID');
}

function verifyLive(b, { queues, ptis, batch, tokens, balance }) {
  const group = (queues || []).filter((g) => Number(g.machine?.id) === Number(b.extruderId));
  const q = group[0]?.active;
  check(group.length === 1 && Number(q?.id) === Number(b.queueId) && q.status === 'ACTIVA' &&
    q.consumption_order_qr_id === b.mixtureQr && Number(q.shift_session_id) === Number(b.shiftSessionId) &&
    String(q.notes || '').includes(b.namespace) && String(q.notes || '').includes('TEST_ONLY') &&
    Number(q.output_pti_product_id) === Number(b.ptiProductId) && Number(q.container_remaining_quantity_kg) === 250, 'QUEUE_INVALID');
  const pti = (ptis || []).filter((p) => Number(p.id) === Number(b.ptiProductId) && p.is_active === true && Number(p.net_unit_weight_kg) === 0.9);
  check(pti.length === 1 && pti[0].code === b.ptiCode && pti[0].color === b.color, 'PTI_INVALID');
  check(Number(batch?.id) === Number(b.batchId) && batch?.assigned_area?.code === 'EXTRUSION' &&
    String(batch.notes || '').includes(b.namespace) && String(batch.notes || '').includes('TEST_ONLY'), 'BATCH_INVALID');
  for (const token of b.tokens) {
    const matches = (tokens || []).filter((t) => Number(t.id) === Number(token.id) && t.qr_code === token.code &&
      Number(t.batch_id) === Number(b.batchId) && t.is_active === true && t.status === 'UNASSIGNED');
    check(matches.length === 1, 'VIRGIN_QR_INVALID');
  }
  check(Number(balance?.batch_size_kg) === 250 && Number(balance?.remaining_mixture_kg) === 250 &&
    Number(balance?.good_output_kg) === 0 && Number(balance?.total_scrap_kg) === 0, 'MASS_BALANCE_INVALID');
}

function verifyScanPayload(b, p) {
  check(Number(p?.pti_material_id) === Number(b.ptiProductId) && Number(p?.extruder_id) === Number(b.extruderId) &&
    Number(p?.quantity) === 200 && Number(p?.estimated_scrap_weight_kg) === 10 && p?.scrap_category === 'OPERATIVA' &&
    p?.scrap_reason === 'DESPERDICIO_OPERATIVO' && p?.scrap_color === b.color && !p.rack_qr &&
    String(p?.notes || '').includes(b.namespace) && String(p?.notes || '').includes('TEST_ONLY'), 'SCAN_PAYLOAD_INVALID');
}

function verifyResult(b, { balance, racks, entries, scans }) {
  check(Number(balance?.batch_size_kg) === 250 && Number(balance?.good_output_kg) === 180 &&
    Number(balance?.total_scrap_kg) === 10 && Number(balance?.remaining_mixture_kg) === 60, 'BALANCE_READBACK_INVALID');
  const selected = (racks || []).filter((r) => b.tokens.some((t) => t.code === r.qr_code));
  check(selected.length === 2 && new Set(entries?.map((e) => Number(e.rack_id))).size === 2 && selected.every((r) => Number(r.current_quantity) === 100 &&
    Number(r.current_pti_product_id) === Number(b.ptiProductId)) && Array.isArray(entries) && entries.length === 2 &&
    entries.every((e) => selected.some((r) => Number(r.id) === Number(e.rack_id))) &&
    entries.reduce((n, e) => n + Number(e.pieces), 0) === 200 &&
    Math.abs(entries.reduce((n, e) => n + Number(e.net_weight_kg), 0) - 180) < 0.001, 'RACK_READBACK_INVALID');
  check(Array.isArray(scans) && b.tokens.every((t) => scans.some((s) => s.scanned_code === t.code &&
    (s.traceability_events || []).some((e) => e.event_type === 'PRODUCCION_EXTRUSION' && e.metadata?.mixture_qr === b.mixtureQr))),
  'GENEALOGY_READBACK_INVALID');
}
module.exports = { hash, verifySource, verifyLive, verifyScanPayload, verifyResult };
