'use strict';
const crypto = require('node:crypto');
const V3_EXECUTION_SHA256 = 'e41d2b5a086421c76d21af8369d19a6effe8a7e86e2c87bf28994fedd4edf7d5';
function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 execution recovery v4 refused: ${message}`), {
    code: 'RUN12_V8_EXECUTION_RECOVERY_V4_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function verifyV3FailureEvents(events, expected = {}) {
  const names = ['RUN12_V8_EXECUTION_V3_PREFLIGHT', 'RUN12_V8_EXECUTION_V3_INCOMPLETE_NO_RETRY',
    'RUN12_V8_EXECUTION_V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === names.length &&
    events.every((event, index) => event?.event === names[index]),
  'v3 execution journal is not the exact pre-dispatch failure');
  const [preflight, incomplete, post] = events;
  const active = (preflight.before?.queueGroups || []).find(group => Number(group.machine?.id) === 5)?.active;
  const rack = (preflight.before?.racks || []).find(row => Number(row.id) === 5);
  check(preflight.runId === 'RUN-12' && preflight.target?.profile === 'industrial-disposable' &&
    preflight.target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    preflight.target?.host === '127.0.0.1' && Number(preflight.target?.port) === 5432 &&
    preflight.target?.runtimeRole === 'traceflow_test_disposable_app' &&
    preflight.target?.owner === 'traceflow_test_disposable_migrator' &&
    preflight.target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    preflight.target?.instanceId === expected.instanceId && preflight.v8ChainSha256 === expected.v8ChainSha256 &&
    preflight.bindingSha256 === expected.bindingSha256 && preflight.v7RecoverySha256 === expected.v7RecoverySha256 &&
    preflight.namespace === expected.namespace && Number(preflight.queueId) === 7 && Number(preflight.rackId) === 5 &&
    preflight.rackQr === 'EXT-000000054' && preflight.guards === 60 &&
    Number(preflight.before?.shift?.id) === 3 && preflight.before.shift.status === 'ABIERTO' &&
    preflight.before.shift.is_expired === false && !preflight.before.shift.handoff_ready_at &&
    Number(active?.id) === 7 && active.status === 'ACTIVA' && Number(active.container_remaining_quantity_kg) === 500 &&
    Number(preflight.before?.balance?.batch_size_kg) === 500 &&
    Number(preflight.before.balance.good_output_kg) === 0 && Number(preflight.before.balance.total_scrap_kg) === 0 &&
    Number(preflight.before.balance.remaining_mixture_kg) === 500 &&
    preflight.before.balance.production_entries?.length === 0 && preflight.before.balance.scrap_logs?.length === 0 &&
    preflight.before.logs?.length === 0 && Number(rack?.id) === 5 && rack.qr_code === 'EXT-000000054' &&
    rack.status === 'VACIO' && Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
    incomplete.code === 'FAILED' && Array.isArray(incomplete.blockedWrites) && incomplete.blockedWrites.length === 0 &&
    post.guards === 60 && post.v8ChainSha256 === expected.v8ChainSha256,
  'v3 target, queue, rack, no-output state, or protection evidence differs');
  check(!events.some(event => event.operation === 'RACK_INGRESS' || event.operation === 'RACK_CREATE' ||
    event.event === 'UI_WRITE_DISPATCH_ARMED' || event.event === 'PERSISTED_READBACK_VERIFIED'),
  'v3 execution journal includes a dispatched or persisted operation');
  return Object.freeze({ events, sha256: V3_EXECUTION_SHA256, dispatchCount: 0, queueId: 7, rackId: 5 });
}

function verifyV3FailureJournal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V3_EXECUTION_SHA256 && String(sidecar || '').trim().toLowerCase() === V3_EXECUTION_SHA256,
    'the immutable v3 execution journal or sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v3 execution journal is invalid JSON Lines'); }
  return verifyV3FailureEvents(events, expected);
}

module.exports = { V3_EXECUTION_SHA256, sha256, verifyV3FailureEvents, verifyV3FailureJournal };
