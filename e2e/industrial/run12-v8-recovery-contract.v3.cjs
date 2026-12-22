'use strict';

const crypto = require('node:crypto');

const V2_JOURNAL_SHA256 = '0714f91a0dcfa2991d1653bff2471455205af574ffc1e70356a360b43233f313';
const V2_BATCH_IDS = Object.freeze([22, 23]);

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery v3 refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_V3_PROOF_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function rows(value) {
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'codes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}

function verifyV2Events(events, expected) {
  const names = ['RECOVERY_PREFLIGHT', 'RECOVERY_LIVE_STATE_VERIFIED',
    'QR_BATCH_DISPATCH_ARMED', 'QR_BATCH_RESPONSE', 'QR_BATCH_READBACK_VERIFIED',
    'QR_BATCH_DISPATCH_ARMED', 'QR_BATCH_RESPONSE', 'QR_BATCH_READBACK_VERIFIED',
    'RECOVERY_MIX_BEGIN', 'RECOVERY_INCOMPLETE_NO_RETRY', 'POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(events.length === names.length && events.every((event, index) => event.event === names[index]),
    'v2 journal is not the exact two-batch, pre-mix failure sequence');
  check(events.every(event => event.operation !== 'MIX' || event.event !== 'UI_WRITE_DISPATCH_ARMED') &&
    !events.some(event => event.event === 'UI_WRITE_DISPATCH_ARMED' && String(event.operation || '').toUpperCase() === 'MIX') &&
    !events.some(event => ['RECOVERY_MIX_PERSISTED', 'MIX_PERSISTED'].includes(event.event)),
  'v2 journal contains a MIX dispatch or persistence marker');
  const [preflight, live] = events;
  check(preflight.runId === 'RUN-12' && preflight.namespace === expected?.namespace &&
    preflight.operationKey?.toUpperCase() === expected?.operationKey?.toUpperCase() &&
    preflight.v8ChainSha256 === expected?.v8ChainSha256 && preflight.v6ChainSha256 === expected?.v6ChainSha256 &&
    preflight.instanceId === expected?.instanceId && preflight.guards === 60 &&
    live.orderUuid === expected?.odcUuid && live.status === 'SURTIDA' && live.receiptCount === 6 &&
    live.guards === 60 && events[10].guards === 60,
  'v2 preflight, fulfilled ODC, fingerprint or 60-guard evidence differs');
  const expectedLabels = ['mix container', 'PTI racks'];
  const batches = [0, 1].map(index => {
    const start = 2 + index * 3;
    const [armed, response, verified] = events.slice(start, start + 3);
    const label = expectedLabels[index], notes = `[${expected.namespace}] TEST_ONLY RUN-12 ${label}`;
    check(armed.runId === 'RUN-12' && armed.namespace === expected.namespace && armed.area === 'EXTRUSION' &&
      armed.quantity === 1 && armed.payload?.area_code === 'EXTRUSION' && armed.payload?.quantity === 1 &&
      armed.payload?.notes === notes && response.status === 201 && response.batchId === V2_BATCH_IDS[index] &&
      verified.runId === 'RUN-12' && verified.batchId === V2_BATCH_IDS[index] &&
      Array.isArray(verified.codes) && verified.codes.length === 1 && String(verified.codes[0] || '').trim(),
    `v2 ${label} batch is not the exact successful persisted batch`);
    return Object.freeze({ id: V2_BATCH_IDS[index], label, notes, code: String(verified.codes[0]).trim() });
  });
  check(batches[0].code !== batches[1].code && events[8].runId === 'RUN-12' &&
    Number(events[8].formulaId) > 0 && events[8].containerQr === batches[0].code &&
    events[9].event === 'RECOVERY_INCOMPLETE_NO_RETRY',
  'v2 QR identities or failed pre-dispatch MIX marker differ');
  return Object.freeze({ sha256: V2_JOURNAL_SHA256, operationKey: String(preflight.operationKey),
    namespace: preflight.namespace, batches: Object.freeze(batches), events: Object.freeze(events) });
}

function verifyV2NoMixDispatch({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''));
  check(sha256(bytes) === V2_JOURNAL_SHA256 && String(sidecar || '').trim().toLowerCase() === V2_JOURNAL_SHA256,
    'the immutable v2 journal hash or sidecar differs');
  const events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  return verifyV2Events(events, expected);
}

function assertExistingQrBatches({ batchRows, availableCodeRows, areaRows, proof, namespace } = {}) {
  check(proof?.batches?.length === 2 && namespace === proof.namespace,
    'the protected v2 batch proof and operation namespace are required');
  const batches = rows(batchRows), tokens = rows(availableCodeRows), areas = rows(areaRows);
  const extrusionAreas = areas.filter(row => normalized(row.code) === 'EXTRUSION' && row.is_active === true);
  check(extrusionAreas.length === 1 && Number(extrusionAreas[0].id) > 0,
    'one active EXTRUSION area must be present in the application readback');
  const areaId = Number(extrusionAreas[0].id);
  const found = proof.batches.map(expected => {
    const matches = batches.filter(row => Number(row.id) === expected.id);
    check(matches.length === 1, `existing QR batch ${expected.id} is missing or duplicated`);
    const batch = matches[0];
    check(String(batch.notes || '') === expected.notes && normalized(batch.assigned_area?.code) === 'EXTRUSION' &&
      Number(batch.assigned_area?.id) === areaId && Number(batch.quantity) === 1,
    `existing QR batch ${expected.id} does not match its recorded namespace, area and count`);
    const matchesTokens = tokens.filter(row => Number(row.batch_id) === expected.id);
    check(matchesTokens.length === 1 && normalized(matchesTokens[0].qr_code) === normalized(expected.code) &&
      Number(matchesTokens[0].batch_assigned_area_id) === areaId && normalized(matchesTokens[0].status) === 'UNASSIGNED' &&
      matchesTokens[0].is_active === true,
    `QR identity from batch ${expected.id} is missing, assigned, consumed or has changed`);
    return Object.freeze({ ...expected, batch, token: matchesTokens[0] });
  });
  check(found[0].code !== found[1].code && new Set(found.map(row => row.id)).size === 2,
    'the container and rack QR identities must be distinct');
  return Object.freeze({ areaId, containerQr: found[0].code, rackQr: found[1].code,
    batches: Object.freeze(found) });
}

module.exports = { V2_JOURNAL_SHA256, V2_BATCH_IDS, sha256, rows, verifyV2Events, verifyV2NoMixDispatch, assertExistingQrBatches };
