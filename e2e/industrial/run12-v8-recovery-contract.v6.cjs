'use strict';

const crypto = require('node:crypto');
const V5_JOURNAL_SHA256 = '2c4ae785ba9b71ad6296fca5bfca9f0fd5cddaf94d32d650d4b46a67c3f8c343';

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery v6 refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_V6_PROOF_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function verifyV5Events(events, expected = {}) {
  const names = ['RECOVERY_V5_PREFLIGHT', 'RECOVERY_V5_ACTIVE_STATE_VERIFIED',
    'RECOVERY_V5_INCOMPLETE_NO_RETRY', 'V5_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === names.length &&
    events.every((event, index) => event?.event === names[index]),
  'v5 journal is not the exact active-state, pre-rack continuation');
  const [preflight, active, incomplete, post] = events;
  check(preflight.runId === 'RUN-12' &&
    preflight.target?.profile === 'industrial-disposable' &&
    preflight.target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    preflight.target?.host === '127.0.0.1' && Number(preflight.target?.port) === 5432 &&
    preflight.target?.runtimeRole === 'traceflow_test_disposable_app' &&
    preflight.target?.owner === 'traceflow_test_disposable_migrator' &&
    preflight.target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    preflight.target?.instanceId === expected.instanceId &&
    preflight.v8ChainSha256 === expected.v8ChainSha256 && preflight.v6ChainSha256 === expected.v6ChainSha256 &&
    preflight.namespace === expected.namespace && preflight.executionKey === expected.operationKey &&
    preflight.catalogNamespace === expected.catalogNamespace &&
    preflight.previousRecoveryV2Sha256 === expected.v2Sha256 &&
    preflight.previousRecoveryV3Sha256 === expected.v3Sha256 &&
    preflight.previousRecoveryV4Sha256 === expected.v4Sha256 &&
    Number(preflight.queueId) === 7 && Number(preflight.formulaId) === Number(expected.formulaId) &&
    Number(preflight.ptiProductId) === Number(expected.ptiProductId) &&
    Number(preflight.activationTraceEventId) === Number(expected.activationEventId) &&
    Number(preflight.actorUserId) === Number(expected.actorUserId) &&
    Number(preflight.shiftSessionId) === Number(expected.shiftSessionId) && preflight.guards === 60 &&
    Number(active.queueId) === 7 && active.status === 'ACTIVA' && Number(active.remainingKg) === 500 &&
    Number(active.productionEntries) === 0 && Number(active.scrapLogs) === 0 &&
    Number(active.activationTraceEventId) === Number(expected.activationEventId) &&
    Number(active.childTraceCount) === 6 && active.rackQr === expected.rackQr && active.rackUnassigned === true &&
    active.guards === 60 && incomplete.code === 'FAILED' && Number(incomplete.rackRequestContextCount) === 0 &&
    Array.isArray(incomplete.blockedWrites) && incomplete.blockedWrites.length === 0 &&
    post.guards === 60 && post.v8ChainSha256 === expected.v8ChainSha256,
  'v5 active-queue identity, full balance, unused rack QR, or protection evidence differs');
  check(!events.some(event => event.operation === 'QUEUE_ACTIVATION' || event.operation === 'RACK_CREATE' ||
    event.event === 'RECOVERY_V5_BINDING_SEALED'), 'v5 journal contains a repeat or a rack/binding write');
  return Object.freeze({ events, sha256: V5_JOURNAL_SHA256, queueId: 7,
    activationEventId: Number(preflight.activationTraceEventId), actorUserId: Number(preflight.actorUserId),
    shiftSessionId: Number(preflight.shiftSessionId) });
}

function verifyV5Journal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V5_JOURNAL_SHA256 && String(sidecar || '').trim().toLowerCase() === V5_JOURNAL_SHA256,
    'the immutable v5 journal or sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v5 journal is not valid JSON Lines'); }
  return verifyV5Events(events, expected);
}

module.exports = { V5_JOURNAL_SHA256, sha256, verifyV5Events, verifyV5Journal };
