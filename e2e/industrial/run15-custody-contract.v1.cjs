'use strict';

const crypto = require('node:crypto');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function requireThat(condition, code) {
  if (!condition) throw Object.assign(new Error(`RUN-15 blocked: ${code}.`), { code });
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function verifySource({ binding, sourceEvidence, expectedInstanceId }) {
  const b = binding;
  requireThat(b?.format === 'traceflow-run15-custody-v1' && b.status === 'SOURCE_READBACK_VERIFIED' &&
    b.testOnly === true && UUID_PATTERN.test(String(b.executionKey || '')) &&
    b.namespace === `TEST_ONLY:TF-RUN-15-${b.executionKey}` &&
    b.target?.database === TARGET_IDENTITY.database && b.target?.host === TARGET_IDENTITY.host &&
    Number(b.target?.port) === TARGET_IDENTITY.port && b.target?.marker === TARGET_IDENTITY.marker &&
    b.target?.instanceId === expectedInstanceId && UUID_PATTERN.test(String(expectedInstanceId || '')),
  'SOURCE_BINDING_INVALID');
  requireThat(sourceEvidence?.namespace === b.namespace && sourceEvidence?.testOnly === true &&
    sourceEvidence?.transport === 'APPROVED_UI' && sourceEvidence?.operation === 'TELARES_FINISH' &&
    Number(sourceEvidence?.rollId) === Number(b.rollId) && Number(sourceEvidence?.runId) === Number(b.runId) &&
    Number(sourceEvidence?.eventId) === Number(b.eventId) && sourceEvidence?.qrCode === b.qrCode &&
    digest(sourceEvidence) === b.sourceEvidenceSha256 &&
    [b.rollId, b.runId, b.eventId, b.specificationId].every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0) &&
    typeof b.qrCode === 'string' && b.qrCode.length > 0 && ['LAMINADO', 'GLOBO'].includes(b.destination),
  'SOURCE_EVIDENCE_INVALID');
  return b;
}

function verifyEligibility(binding, { options, orders, scan }) {
  const b = binding;
  const specs = (Array.isArray(options) ? options : []).filter((s) => Number(s.id) === Number(b.specificationId) &&
    s.destination_area_code === b.destination);
  requireThat(specs.length === 1, 'SPECIFICATION_NOT_UNIQUE');
  const rolls = (specs[0].eligible_rolls || []).filter((r) => Number(r.id) === Number(b.rollId) && r.qr_code === b.qrCode);
  requireThat(rolls.length === 1 && specs[0].eligible_rolls[0] === rolls[0] && rolls[0].current_stage === 'TELARES' &&
    rolls[0].next_allowed_stage === b.destination && Array.isArray(rolls[0].route) && rolls[0].route.includes(b.destination),
  'ROLL_NOT_FIRST_COMPATIBLE');
  requireThat(Array.isArray(orders) && !orders.some((o) => o.destination_area_code === b.destination &&
    ['REQUESTED', 'PARTIALLY_PICKED'].includes(o.status)), 'COMPETING_ORDER_EXISTS');
  const event = (scan?.traceability_events || []).filter((e) => Number(e.id) === Number(b.eventId) &&
    e.event_type === 'FINALIZED' && e.entity_type === 'VIAJERO_ROLL' && Number(e.entity_id) === Number(b.rollId) &&
    Number(e.metadata?.run_id) === Number(b.runId));
  const actions = scan?.mobile_context?.allowed_actions || [];
  requireThat(scan?.scanned_code === b.qrCode && event.length === 1 &&
    actions.some((a) => a.key === 'TRANSFER_TO_AREA'), 'TRACEABILITY_PROOF_MISSING');
  return rolls[0];
}

function verifyOrderPayload(binding, payload) {
  requireThat(payload?.destination_area_code === binding.destination && Number(payload?.specification_id) === Number(binding.specificationId) &&
    Number(payload?.requested_roll_count) === 1 && payload?.is_urgent !== true, 'ORDER_PAYLOAD_MISMATCH');
}

function verifyPickupPayload(binding, payload) {
  requireThat(payload?.qr_code === binding.qrCode && (!payload.destination_area_code || payload.destination_area_code === binding.destination),
    'PICKUP_PAYLOAD_MISMATCH');
}

function verifyCustodyReadback(binding, orderId, orders, scan) {
  const matched = (Array.isArray(orders) ? orders : []).filter((o) => Number(o.id) === Number(orderId) &&
    o.destination_area_code === binding.destination && Number(o.target_specification?.id) === Number(binding.specificationId));
  requireThat(matched.length === 1 && matched[0].status === 'PICKED' && matched[0].picked_count === 1 &&
    matched[0].items?.some((i) => i.status === 'PICKED' && Number(i.roll?.id) === Number(binding.rollId) && i.roll?.qr_code === binding.qrCode),
  'ORDER_READBACK_MISMATCH');
  requireThat(scan?.scanned_code === binding.qrCode && scan?.traceable_item?.current_area?.code === binding.destination &&
    scan?.traceable_item?.status === 'RECIBIDO' && (scan?.movements || []).some((m) =>
    m.movement_type === 'TRANSFERENCIA_AREA' && m.to_area?.code === binding.destination && m.reference_folio === matched[0].order_number),
  'CUSTODY_MOVEMENT_MISSING');
}

module.exports = { digest, verifySource, verifyEligibility, verifyOrderPayload, verifyPickupPayload, verifyCustodyReadback };
