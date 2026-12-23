'use strict';

const crypto = require('node:crypto');

const V3_JOURNAL_SHA256 = '3d65a9dc1296d84f75e1fe08b4ec3d6e0173a86c49c9acadee5c6f93f4deab69';
const V2_JOURNAL_SHA256 = '0714f91a0dcfa2991d1653bff2471455205af574ffc1e70356a360b43233f313';

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery v4 refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_V4_PROOF_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function norm(value) { return String(value || '').trim().toUpperCase(); }

function verifyV3Events(events, expected = {}) {
  const expectedNames = [
    'RECOVERY_V3_PREFLIGHT', 'RECOVERY_V3_LIVE_STATE_VERIFIED',
    'RECOVERY_V3_EXISTING_QR_REUSED', 'RECOVERY_V3_MIX_BEGIN',
    'UI_WRITE_DISPATCH_ARMED', 'PERSISTED_READBACK_VERIFIED',
    'QUEUE_ACTIVATION_DISPATCH_ARMED', 'RECOVERY_V3_INCOMPLETE_NO_RETRY',
    'V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED',
  ];
  check(Array.isArray(events) && events.length === expectedNames.length &&
    events.every((event, index) => event?.event === expectedNames[index]),
  'the prior v3 journal is not the exact sealed pre-activation continuation');
  const [preflight, live, qr, mixBegin, mixDispatch, mixReadback, activationArmed, stopped, post] = events;
  check(preflight.runId === 'RUN-12' && preflight.instanceId === expected.instanceId &&
    preflight.v8ChainSha256 === expected.v8ChainSha256 && preflight.v6ChainSha256 === expected.v6ChainSha256 &&
    preflight.namespace === expected.namespace &&
    String(preflight.operationKey || '').toUpperCase() === String(expected.operationKey || '').toUpperCase() &&
    preflight.catalogNamespace === expected.catalogNamespace &&
    (!expected.originalPrepSha256 || preflight.originalPrepSha256 === expected.originalPrepSha256) &&
    (!expected.recoveryV1Sha256 || preflight.recoveryV1Sha256 === expected.recoveryV1Sha256) &&
    preflight.previousRecoveryV2Sha256 === V2_JOURNAL_SHA256 && preflight.guards === 60 &&
    live.orderUuid === expected.odcUuid && live.status === 'SURTIDA' && live.receiptCount === 6 &&
    live.childCount === 6 && live.fifoChecked === true && live.guards === 60 &&
    Number(live.extruderId) === Number(expected.extruderId) && Number(live.actorUserId) > 0 &&
    Number(live.shiftSessionId) > 0 && qr.previousRecoveryV2Sha256 === V2_JOURNAL_SHA256 &&
    Number(qr.containerBatchId) === 22 && Number(qr.rackBatchId) === 23 &&
    qr.bothUnassigned === true && norm(qr.containerQr) && norm(qr.rackQr) && qr.containerQr !== qr.rackQr &&
    mixBegin.runId === 'RUN-12' && Number(mixBegin.formulaId) === Number(expected.formulaId) &&
    mixBegin.formulaCode === expected.formulaCode &&
    Number(mixBegin.inputCount) === 6 && norm(mixBegin.containerQr) === norm(qr.containerQr) &&
    mixDispatch.operation === 'MIX' && mixDispatch.runId === 'RUN-12' &&
    Number(mixDispatch.formulaId) === Number(expected.formulaId) && mixDispatch.formulaCode === expected.formulaCode &&
    norm(mixDispatch.containerQrCodes?.[0]) === norm(qr.containerQr) &&
    Array.isArray(mixDispatch.inputQrCodes) && mixDispatch.inputQrCodes.length === 6 &&
    mixReadback.operation === 'MIX' && Number(mixReadback.queueId) === 7 &&
    mixReadback.status === 'EN_ESPERA' && Number(mixReadback.remainingKg) === 500 &&
    Number(mixReadback.formulaId) === Number(expected.formulaId) && mixReadback.formulaCode === expected.formulaCode &&
    Number(mixReadback.ptiProductId) === Number(expected.ptiProductId) &&
    norm(activationArmed.qrCode) === norm(qr.containerQr) &&
    Number(activationArmed.extruderId) === Number(expected.extruderId) &&
    Number(activationArmed.sessionId) === Number(live.shiftSessionId) &&
    Number(mixReadback.approval?.actorUserId) === Number(live.actorUserId) &&
    Number(mixReadback.approval?.approverUserId) > 0 &&
    Number(mixReadback.approval?.approverUserId) !== Number(live.actorUserId) &&
    mixReadback.approval?.approverRole === 'ADMIN_GENERAL' &&
    Boolean(mixReadback.approval?.approvalId) &&
    activationArmed.operation === 'QUEUE_ACTIVATION' && Number(activationArmed.queueId) === 7 &&
    stopped.code === 'RUN07_QUEUE_ACTIVATION_UNSAFE' && stopped.previousRecoveryV2Sha256 === V2_JOURNAL_SHA256 &&
    post.guards === 60 && (!post.v8ChainSha256 || post.v8ChainSha256 === expected.v8ChainSha256),
  'the v3 target, preparation, approval, reused QRs, persisted queue, or guard evidence differs');
  check(events.filter(event => event.event === 'UI_WRITE_DISPATCH_ARMED').length === 1 &&
    !events.some(event => event.event === 'QUEUE_ACTIVATION_READBACK_VERIFIED' ||
      (event.event === 'UI_WRITE_DISPATCH_ARMED' && event.operation === 'QUEUE_ACTIVATION') ||
      event.operation === 'RACK_CREATE' || event.event === 'RECOVERY_V3_BINDING_SEALED'),
  'the v3 journal shows a repeated activation, rack, or binding operation');
  return Object.freeze({ events, preflight, live, qr, mixReadback,
    actorUserId: Number(live.actorUserId), shiftSessionId: Number(live.shiftSessionId),
    queueId: Number(mixReadback.queueId), approval: Object.freeze({ ...mixReadback.approval }) });
}

function verifyV3Journal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V3_JOURNAL_SHA256 && String(sidecar || '').trim().toLowerCase() === V3_JOURNAL_SHA256,
    'the immutable v3 journal or its SHA-256 sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v3 journal is not valid JSON Lines'); }
  return Object.freeze({ ...verifyV3Events(events, expected), sha256: V3_JOURNAL_SHA256 });
}

function assertSingleWaitingQueue(groups, expected) {
  const machines = (Array.isArray(groups) ? groups : []).filter(group => Number(group?.machine?.id) === Number(expected.extruderId));
  check(machines.length === 1, 'the bound extruder is missing or ambiguous');
  const machine = machines[0];
  const all = [machine.active, ...(machine.waiting || []), ...(machine.paused || [])].filter(Boolean);
  const matches = all.filter(row => Number(row.id) === Number(expected.queueId));
  check(matches.length === 1 && matches[0].status === 'EN_ESPERA' && !machine.active &&
    Number(matches[0].formula_id) === Number(expected.formulaId) &&
    Number(matches[0].output_pti_product_id) === Number(expected.ptiProductId) &&
    Number(matches[0].shift_session_id) === Number(expected.shiftSessionId) &&
    Number(matches[0].process_preparation_id) > 0 && Number(matches[0].extruder_id) === Number(expected.extruderId) &&
    norm(matches[0].consumption_order_qr_id) === norm(expected.containerQr),
  'the exact persisted preparation is not the sole waiting queue on its idle extruder');
  return Object.freeze({ machine, row: matches[0] });
}

function assertMixBefore({ queue, balance, trace, expected } = {}) {
  check(Number(queue?.id) === Number(expected.queueId) && queue.status === 'EN_ESPERA' &&
    Number(balance?.batch_size_kg) === 500 && Number(balance?.remaining_mixture_kg) === 500 &&
    Number(balance?.good_output_kg) === 0 && Number(balance?.total_scrap_kg) === 0 &&
    Number(balance?.actual_scrap_kg || 0) === 0 && Array.isArray(balance?.production_entries) &&
    balance.production_entries.length === 0 && Array.isArray(balance?.scrap_logs) && balance.scrap_logs.length === 0 &&
    Array.isArray(trace?.traceability_links?.parents) && trace.traceability_links.parents.length === 6 &&
    Array.isArray(trace?.traceability_events) &&
    !trace.traceability_events.some(event => event.event_type === 'MEZCLA_CARGADA_EXTRUSORA'),
  'the v3 mixture balance, six-parent genealogy, or pre-activation event state differs');
  return true;
}

function assertFulfilledOrderAfterMix({ order, prior, ingredients, children, traceReadbacks } = {}) {
  check(order?.uuid === prior?.odcUuid && order?.status === 'SURTIDA' &&
    String(order.notes || '').includes(prior.odcNamespace) &&
    Number(order.requested_by) === Number(prior.requesterId) &&
    Array.isArray(order.items) && order.items.length === 6 &&
    Array.isArray(traceReadbacks) && traceReadbacks.length === 6 &&
    children && Object.keys(children).length === 6,
  'the sealed fulfilled ODC identity and six source line identities must remain persisted');
  const seen = new Set();
  for (const ingredient of ingredients) {
    const materialId = Number(ingredient.materialId);
    const receipt = prior.receipts.find(row => Number(row.materialId) === materialId);
    const qr = String(children[materialId] || '').trim();
    const lines = order.items.filter(row => Number(row.material_id) === materialId);
    const traces = traceReadbacks.filter(row => norm(row?.scanned_code) === norm(qr));
    const line = lines[0];
    const childQr = String(line?.child_qr?.qr_code || line?.child_qr?.industrialCode || '').trim();
    const item = traces[0]?.traceable_item;
    check(receipt && lines.length === 1 && qr && norm(childQr) === norm(qr) &&
      Number(line.lote_id) === Number(receipt.lotId) && Number(line.unit_id) === Number(receipt.unitId) &&
      Math.abs(Number(line.requested_quantity) - Number(ingredient.quantity)) < 0.001 &&
      Math.abs(Number(line.fulfilled_quantity) - Number(ingredient.quantity)) < 0.001 &&
      traces.length === 1 && item?.item_type === 'RAW_MATERIAL_LOT' &&
      Number(item.material_id) === materialId && Number(item.id) > 0 &&
      Math.abs(Number(item.quantity_initial) - Number(ingredient.quantity)) < 0.001,
    `source receipt line ${materialId} or its child trace identity differs from the sealed RUN-12 record`);
    check(!seen.has(norm(qr)), 'two fulfilled order lines point to the same child QR identity');
    seen.add(norm(qr));
  }
  return Object.freeze({ children, traceableChildCount: seen.size, odcUuid: prior.odcUuid });
}

function assertLiveFormulaAfterMix({ detail, expected, ingredients } = {}) {
  check(Number(detail?.id) === Number(expected?.formulaId) && detail?.code === expected?.formulaCode &&
    detail?.is_active === true && Number(detail?.batch_size_kg) === 500 &&
    Array.isArray(detail?.items) && detail.items.length === ingredients.length && ingredients.length === 6,
  'the active V8 formula identity, batch size, or ingredient count changed');
  const recipe = detail.items.map(item => {
    const materialId = Number(item.material_id || item.material?.id);
    const quantity = Number(item.required_quantity);
    const allowed = (item.allowed_material_ids || [materialId]).map(Number);
    check(ingredients.some(row => Number(row.materialId) === materialId) &&
      allowed.length === 1 && allowed[0] === materialId && Number.isFinite(quantity) && quantity > 0 &&
      norm(item.unit || item.ingredient_unit || 'KG') === 'KG',
    `live formula material ${materialId} or its unit/allowed-material contract changed`);
    return Object.freeze({ materialId, quantity });
  });
  check(new Set(recipe.map(row => row.materialId)).size === 6 &&
    Math.abs(recipe.reduce((sum, row) => sum + row.quantity, 0) - 500) <= 0.005 &&
    ingredients.every(row => recipe.some(item => Number(item.materialId) === Number(row.materialId) &&
      Math.abs(Number(item.quantity) - Number(row.quantity)) <= 0.001)),
  'live V8 recipe must match the six sealed TEST_ONLY ingredients and total 500 kg');
  return Object.freeze(recipe);
}

function assertPreparedMixGenealogy({ trace, children, ingredients, outputKg = 500 } = {}) {
  const parents = trace?.traceability_links?.parents || [];
  const mapped = ingredients.map(ingredient => {
    const materialId = Number(ingredient.materialId);
    const qr = String(children?.[materialId] || '').trim();
    const matches = parents.filter(parent => norm(parent.qrId) === norm(qr));
    const parent = matches[0];
    const inputQuantity = Number.parseFloat(String(parent?.quantity || '').split(' ')[0]);
    return { materialId, qr, matches, parent, inputQuantity };
  });
  check(Number.isFinite(Number(outputKg)) && Number(outputKg) > 0 && parents.length === ingredients.length &&
    ingredients.length === 6 && mapped.every((row, index) => row.matches.length === 1 &&
      row.parent.link_type === 'PREPARACION_FORMULA' &&
      Math.abs(Number(row.parent.quantity_generated) - Number(outputKg)) < 0.001 &&
      Math.abs(row.inputQuantity - Number(ingredients[index].quantity)) < 0.001 &&
      (row.parent.quantity_used == null || Math.abs(Number(row.parent.quantity_used) - Number(ingredients[index].quantity)) < 0.001) &&
      (row.parent.scrap_quantity == null || Math.abs(Number(row.parent.scrap_quantity)) < 0.001) &&
      norm(row.parent.unit || 'KG') === 'KG'),
  `persisted mix input allocations or full-container output references differ: ${JSON.stringify({ parentCount: parents.length,
    expectedOutputKg: Number(outputKg), observed: mapped.map(row => ({ materialId: row.materialId, qr: row.qr,
      linkType: row.parent?.link_type, input: row.parent?.quantity, generated: row.parent?.quantity_generated,
      used: row.parent?.quantity_used, scrap: row.parent?.scrap_quantity, unit: row.parent?.unit })) })}`);
  return Object.freeze({ parentCount: parents.length,
    inputKg: ingredients.reduce((sum, row) => sum + Number(row.quantity), 0),
    generatedOutputKg: Number(outputKg), generatedOutputReferences: parents.length });
}

module.exports = { V3_JOURNAL_SHA256, V2_JOURNAL_SHA256, sha256, verifyV3Events,
  verifyV3Journal, assertSingleWaitingQueue, assertMixBefore, assertFulfilledOrderAfterMix, assertLiveFormulaAfterMix,
  assertPreparedMixGenealogy };
