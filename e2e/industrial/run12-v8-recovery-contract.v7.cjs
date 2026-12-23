'use strict';

const crypto = require('node:crypto');
const V6_JOURNAL_SHA256 = '18049dcb9b7a64d07b727cb3c8e1a3dabbe24218d9afe3e48e3323a8a0933dbf';
function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery v7 refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_V7_PROOF_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function verifyV6Events(events, expected = {}) {
  const names = ['RECOVERY_V6_PREFLIGHT', 'RECOVERY_V6_ACTIVE_STATE_VERIFIED',
    'RECOVERY_V6_PRIOR_ACTIVATION_COUNTER_DISCREPANCY', 'RECOVERY_V6_INCOMPLETE_NO_RETRY',
    'V6_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === names.length &&
    events.every((event, index) => event?.event === names[index]),
  'v6 journal is not the exact incomplete, pre-rack continuation');
  const [preflight, active, discrepancy, incomplete, post] = events;
  check(preflight.runId === 'RUN-12' && preflight.target?.profile === 'industrial-disposable' &&
    preflight.target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    preflight.target?.host === '127.0.0.1' && Number(preflight.target?.port) === 5432 &&
    preflight.target?.runtimeRole === 'traceflow_test_disposable_app' &&
    preflight.target?.owner === 'traceflow_test_disposable_migrator' &&
    preflight.target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    preflight.target?.instanceId === expected.instanceId && preflight.v8ChainSha256 === expected.v8ChainSha256 &&
    preflight.v6ChainSha256 === expected.v6ChainSha256 && preflight.namespace === expected.namespace &&
    preflight.executionKey === expected.operationKey && preflight.catalogNamespace === expected.catalogNamespace &&
    Number(preflight.queueId) === 7 && Number(preflight.activationTraceEventId) === 187 &&
    Number(preflight.actorUserId) === 20 && Number(preflight.shiftSessionId) === 3 && preflight.guards === 60 &&
    Number(active.queueId) === 7 && active.status === 'ACTIVA' && Number(active.remainingKg) === 500 &&
    Number(active.productionEntries) === 0 && Number(active.scrapLogs) === 0 &&
    Number(active.activationTraceEventId) === 187 && active.rackQr === 'EXT-000000054' &&
    active.rackUnassigned === true && active.guards === 60 &&
    discrepancy.sourceJournal === 'run-12-v8.recovery.v4.jsonl' &&
    discrepancy.sourceJournalSha256 === expected.v4Sha256 && Number(discrepancy.reportedActivationRequests) === 0 &&
    Number(discrepancy.observedActivationDispatches) === 1 &&
    Number(discrepancy.observedActivationReadbacks) === 1 && Number(discrepancy.persistedTraceEventId) === 187 &&
    discrepancy.reconciledByReadOnlyV5State === true && incomplete.code === 'FAILED' &&
    Number(incomplete.rackRequestContextCount) === 0 && Array.isArray(incomplete.blockedWrites) &&
    incomplete.blockedWrites.length === 0 && post.guards === 60 && post.v8ChainSha256 === expected.v8ChainSha256,
  'v6 target, exact active-state readback, failure-before-rack, or post-guard evidence differs');
  check(!events.some(event => event.operation === 'RACK_CREATE' ||
    event.event === 'UI_WRITE_DISPATCH_ARMED' || event.event === 'PERSISTED_READBACK_VERIFIED' ||
    event.event === 'RECOVERY_V6_RACK_PERSISTED' || event.event === 'RECOVERY_V6_BINDING_SEALED'),
  'v6 contains evidence of a rack mutation or binding write');
  return Object.freeze({ events, sha256: V6_JOURNAL_SHA256, queueId: 7,
    rackQr: 'EXT-000000054', rackCreationDispatched: false });
}

function verifyV6Journal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V6_JOURNAL_SHA256 && String(sidecar || '').trim().toLowerCase() === V6_JOURNAL_SHA256,
    'the immutable v6 journal or its sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v6 journal is not valid JSON Lines'); }
  return verifyV6Events(events, expected);
}

module.exports = { V6_JOURNAL_SHA256, sha256, verifyV6Events, verifyV6Journal };
