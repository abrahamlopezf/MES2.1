'use strict';
const crypto = require('node:crypto');
const V4_EXECUTION_SHA256 = 'f8a4003eb1bb1599fb076ec4c9e4fefcb126faae2fd8b73eb57f7e769b44c733';
function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 execution verification v5 refused: ${message}`), {
    code: 'RUN12_V8_EXECUTION_VERIFY_V5_INVALID',
  });
}
function check(value, message) { if (!value) fail(message); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function verifyV4PartialEvents(events, expected = {}) {
  const names = ['RUN12_V8_EXECUTION_V4_PREFLIGHT', 'UI_WRITE_DISPATCH_ARMED',
    'PERSISTED_READBACK_VERIFIED', 'RUN12_V8_EXECUTION_V4_INCOMPLETE_NO_RETRY',
    'RUN12_V8_EXECUTION_V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(Array.isArray(events) && events.length === names.length &&
    events.every((event, index) => event?.event === names[index]),
  'v4 execution journal is not the exact one-ingress partial outcome');
  const [preflight, armed, persisted, incomplete, post] = events;
  const beforeQueue = (preflight.before?.queueGroups || []).find(group => Number(group.machine?.id) === 5)?.active;
  check(preflight.runId === 'RUN-12' && preflight.target?.profile === 'industrial-disposable' &&
    preflight.target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    preflight.target?.host === '127.0.0.1' && Number(preflight.target?.port) === 5432 &&
    preflight.target?.runtimeRole === 'traceflow_test_disposable_app' &&
    preflight.target?.owner === 'traceflow_test_disposable_migrator' &&
    preflight.target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    preflight.target?.instanceId === expected.instanceId && preflight.v8ChainSha256 === expected.v8ChainSha256 &&
    preflight.bindingSha256 === expected.bindingSha256 && preflight.v7RecoverySha256 === expected.v7RecoverySha256 &&
    preflight.previousExecutionV3Sha256 === expected.v3ExecutionSha256 &&
    preflight.namespace === expected.namespace && Number(preflight.queueId) === 7 && Number(preflight.rackId) === 5 &&
    preflight.rackQr === 'EXT-000000054' && Number(preflight.actorUserId) === 20 &&
    Number(preflight.shiftSessionId) === 3 && preflight.guards === 60 &&
    Number(preflight.before?.shift?.id) === 3 && preflight.before.shift.status === 'ABIERTO' &&
    Number(beforeQueue?.id) === 7 && beforeQueue.status === 'ACTIVA' &&
    Number(beforeQueue.container_remaining_quantity_kg) === 500 &&
    Number(preflight.before?.balance?.remaining_mixture_kg) === 500 &&
    preflight.before.balance.production_entries?.length === 0 && preflight.before.logs?.length === 0 &&
    armed.operation === 'RACK_INGRESS' && Number(armed.queueId) === 7 && Number(armed.ptiProductId) === 58 &&
    Number(armed.pieces) === 100 && Number(armed.netWeightKg) === 90 && Number(armed.estimatedScrapWeightKg) === 10 &&
    Array.isArray(armed.rackQrCodes) && armed.rackQrCodes.length === 1 && armed.rackQrCodes[0] === 'EXT-000000054' &&
    persisted.operation === 'RACK_INGRESS' && Number(persisted.queueId) === 7 &&
    JSON.stringify(persisted.productionEntryIds) === '[5]' && Number(persisted.scrapId) === 4 &&
    Number(persisted.goodKg) === 90 && Number(persisted.estimatedScrapKg) === 10 &&
    Number(persisted.remainingKg) === 400 && JSON.stringify(persisted.rackIds) === '[5]' &&
    incomplete.code === 'RUN12_V8_EXECUTION_CONTRACT_INVALID' && Array.isArray(incomplete.blockedWrites) &&
    incomplete.blockedWrites.length === 0 && post.guards === 60 && post.v8ChainSha256 === expected.v8ChainSha256,
  'v4 target, one ingress intent, exact response readback, or post-guard evidence differs');
  check(events.filter(event => event.event === 'UI_WRITE_DISPATCH_ARMED' && event.operation === 'RACK_INGRESS').length === 1 &&
    !events.some(event => event.operation === 'QUEUE_ACTIVATION' || event.operation === 'MIX' || event.operation === 'RACK_CREATE'),
  'v4 contains a duplicate ingress or unrelated operation');
  return Object.freeze({ events, sha256: V4_EXECUTION_SHA256, queueId: 7, rackId: 5,
    productionEntryId: 5, scrapId: 4, outcome: 'PARTIAL', measuredScrapKg: null, remainingKg: 400 });
}
function verifyV4PartialJournal({ raw, sidecar, expected } = {}) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  check(sha256(bytes) === V4_EXECUTION_SHA256 && String(sidecar || '').trim().toLowerCase() === V4_EXECUTION_SHA256,
    'the immutable v4 execution journal or sidecar differs');
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('the v4 execution journal is invalid JSON Lines'); }
  return verifyV4PartialEvents(events, expected);
}
module.exports = { V4_EXECUTION_SHA256, sha256, verifyV4PartialEvents, verifyV4PartialJournal };
