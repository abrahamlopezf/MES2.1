'use strict';

const crypto = require('node:crypto');

const V4_JOURNAL_SHA256 = '27f7980b44233e73d8321855fd7d070f7fdefbfae79c2c2266a4038c86df3255';
const V3_JOURNAL_SHA256 = '3d65a9dc1296d84f75e1fe08b4ec3d6e0173a86c49c9acadee5c6f93f4deab69';

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery v5 refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_V5_PROOF_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function verifyV4Events(events, expected = {}) {
  const names = ['RECOVERY_V4_PREFLIGHT', 'RECOVERY_V4_LIVE_STATE_VERIFIED',
    'QUEUE_ACTIVATION_DISPATCH_ARMED', 'QUEUE_ACTIVATION_READBACK_VERIFIED',
    'RECOVERY_V4_INCOMPLETE_NO_RETRY', 'V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === names.length &&
    events.every((event, index) => event?.event === names[index]),
  'v4 journal is not the exact activation-only continuation');
  const [preflight, live, armed, readback, incomplete, post] = events;
  check(preflight.runId === 'RUN-12' && preflight.instanceId === expected.instanceId &&
    preflight.v8ChainSha256 === expected.v8ChainSha256 && preflight.v6ChainSha256 === expected.v6ChainSha256 &&
    preflight.namespace === expected.namespace && preflight.executionKey === expected.operationKey &&
    preflight.catalogNamespace === expected.catalogNamespace &&
    preflight.previousRecoveryV2Sha256 === expected.v2Sha256 &&
    preflight.previousRecoveryV3Sha256 === V3_JOURNAL_SHA256 && preflight.guards === 60 &&
    Number(preflight.queueId) === 7 && Number(preflight.formulaId) === Number(expected.formulaId) &&
    Number(preflight.ptiProductId) === Number(expected.ptiProductId) &&
    Number(preflight.actorUserId) === Number(expected.actorUserId) &&
    Number(preflight.shiftSessionId) === Number(expected.shiftSessionId) &&
    Number(live.queueId) === 7 && live.status === 'EN_ESPERA' && Number(live.remainingKg) === 500 &&
    Number(live.genealogyParents) === 6 && live.rackUnassigned === true && live.guards === 60 &&
    armed.operation === 'QUEUE_ACTIVATION' && Number(armed.queueId) === 7 &&
    Number(armed.extruderId) === Number(expected.extruderId) &&
    Number(armed.sessionId) === Number(expected.shiftSessionId) &&
    readback.operation === 'QUEUE_ACTIVATION' && Number(readback.queueId) === 7 &&
    Number(readback.extruderId) === Number(expected.extruderId) &&
    Number(readback.sessionId) === Number(expected.shiftSessionId) &&
    readback.qrCode === expected.containerQr && Number(readback.eventId) === Number(expected.activationEventId || 187) &&
    incomplete.code === 'RUN12_V8_RECOVERY_V4_GATE' && Number(incomplete.activationRequests) === 0 &&
    Number(incomplete.rackRequests) === 0 && Array.isArray(incomplete.blockedWrites) &&
    incomplete.blockedWrites.length === 0 && post.guards === 60 &&
    post.v8ChainSha256 === expected.v8ChainSha256 &&
    Number(post.rackRequests) === 0,
  'v4 target, exact queue activation readback, no-retry marker, or post-guard evidence differs');
  check(!events.some(event => event.operation === 'MIX' || event.operation === 'RACK_CREATE' ||
    event.event === 'RECOVERY_V4_BINDING_SEALED'), 'v4 journal includes an unexpected repeated mix, rack, or binding');
  const observedActivationDispatches = events.filter(event =>
    event.event === 'QUEUE_ACTIVATION_DISPATCH_ARMED' && event.operation === 'QUEUE_ACTIVATION').length;
  const observedActivationReadbacks = events.filter(event =>
    event.event === 'QUEUE_ACTIVATION_READBACK_VERIFIED' && event.operation === 'QUEUE_ACTIVATION').length;
  check(observedActivationDispatches === 1 && observedActivationReadbacks === 1,
    'v4 must contain one activation dispatch and its single persisted readback');
  return Object.freeze({ events, sha256: V4_JOURNAL_SHA256, queueId: 7,
    activationEventId: Number(readback.eventId), actorUserId: Number(preflight.actorUserId),
    shiftSessionId: Number(preflight.shiftSessionId), observedActivationDispatches,
    observedActivationReadbacks, activationCounterDiscrepancy:
      Number(incomplete.activationRequests) !== observedActivationDispatches ||
      Number(post.activationRequests) !== observedActivationDispatches });
}

function verifyV4Journal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V4_JOURNAL_SHA256 && String(sidecar || '').trim().toLowerCase() === V4_JOURNAL_SHA256,
    'the immutable v4 journal or its sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v4 journal is not valid JSON Lines'); }
  return verifyV4Events(events, expected);
}

function assertSingleActiveQueue(groups, expected) {
  const machines = (Array.isArray(groups) ? groups : []).filter(group => Number(group?.machine?.id) === Number(expected.extruderId));
  check(machines.length === 1, 'the bound extruder is missing or ambiguous');
  const machine = machines[0];
  const all = [machine.active, ...(machine.waiting || []), ...(machine.paused || [])].filter(Boolean);
  const matches = all.filter(row => Number(row.id) === Number(expected.queueId));
  check(matches.length === 1 && Number(machine.active?.id) === Number(expected.queueId) &&
    matches[0].status === 'ACTIVA' && Number(matches[0].formula_id) === Number(expected.formulaId) &&
    Number(matches[0].output_pti_product_id) === Number(expected.ptiProductId) &&
    Number(matches[0].shift_session_id) === Number(expected.shiftSessionId) &&
    Number(matches[0].process_preparation_id) > 0 &&
    String(matches[0].consumption_order_qr_id || '').trim().toUpperCase() === String(expected.containerQr).trim().toUpperCase(),
  'the exact RUN-12 queue is not the sole active prepared mix on its machine');
  return Object.freeze({ machine, row: matches[0] });
}

function assertActiveMixBalance({ queue, balance, expected } = {}) {
  check(Number(queue?.id) === Number(expected.queueId) && queue.status === 'ACTIVA' &&
    Number(balance?.batch_size_kg) === 500 && Number(balance?.remaining_mixture_kg) === 500 &&
    Number(balance?.good_output_kg) === 0 && Number(balance?.total_scrap_kg) === 0 &&
    Number(balance?.actual_scrap_kg || 0) === 0 && Array.isArray(balance?.production_entries) &&
    balance.production_entries.length === 0 && Array.isArray(balance?.scrap_logs) && balance.scrap_logs.length === 0,
  'the active RUN-12 queue must retain its unprocessed 500 kg with no output or scrap');
  return true;
}

module.exports = { V4_JOURNAL_SHA256, V3_JOURNAL_SHA256, sha256, verifyV4Events, verifyV4Journal,
  assertSingleActiveQueue, assertActiveMixBalance };
