'use strict';
const crypto = require('node:crypto');
const REVIEWED_RECOVERY_SHA256 = '0581c3727b352da15252e9c1364f7883e41804ba314fbd0a29424acc2071f4f1';
function assertPriorRecoveryEvents(events, { namespace, instanceId, chainSha256, originalSha256 }) {
  const check = ok => { if (!ok) throw Object.assign(new Error('RUN-09 retry refused: prior journal differs from reviewed pre-dispatch checkpoint.'), { code: 'RUN09_RETRY_PROOF_INVALID' }); };
  const keys = (object, expected) => object && Object.keys(object).sort().join('|') === [...expected].sort().join('|');
  check(Array.isArray(events) && events.length === 3 && keys(events[0], ['event', 'namespace', 'instanceId', 'chainSha256', 'originalSha256', 'guards']) &&
    events[0].event === 'RECOVERY_PREFLIGHT_VERIFIED' && events[0].namespace === namespace && events[0].instanceId === instanceId &&
    events[0].chainSha256 === chainSha256 && events[0].originalSha256 === originalSha256 && events[0].guards === 60 &&
    keys(events[1], ['event']) && events[1].event === 'RECOVERY_LOGIN_BEGIN' &&
    keys(events[2], ['event']) && events[2].event === 'RECOVERY_LIVE_READBACK_BEGIN');
  return events.length;
}
function assertPriorRecovery(raw, expected) {
  if (typeof raw !== 'string' || crypto.createHash('sha256').update(raw).digest('hex') !== REVIEWED_RECOVERY_SHA256) {
    throw Object.assign(new Error('RUN-09 retry refused: prior journal SHA-256 differs from reviewed checkpoint.'), { code: 'RUN09_RETRY_PROOF_INVALID' });
  }
  const events = raw.trim().split(/\r?\n/).map(JSON.parse);
  return { sha256: REVIEWED_RECOVERY_SHA256, events: assertPriorRecoveryEvents(events, expected) };
}
module.exports = { assertPriorRecovery, assertPriorRecoveryEvents, REVIEWED_RECOVERY_SHA256 };
