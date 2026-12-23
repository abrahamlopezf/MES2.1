'use strict';
const crypto = require('node:crypto');
const REVIEWED_V2_SHA256 = '12a356ac8ab89d7db6f1926b5d8c5498ffb092d9cc83f1ea96ae2ded91605b5c';
const { REVIEWED_RECOVERY_SHA256 } = require('./run09-alternate-retry-proof.v2.cjs');
function assertPriorV2Events(events, { namespace, instanceId, chainSha256, originalSha256 }) {
  const check = ok => { if (!ok) throw Object.assign(new Error('RUN-09 retry refused: v2 journal differs from reviewed pre-dispatch checkpoint.'), { code: 'RUN09_RETRY_V3_PROOF_INVALID' }); };
  const keys = (object, expected) => object && Object.keys(object).sort().join('|') === [...expected].sort().join('|');
  check(Array.isArray(events) && events.length === 3 && keys(events[0], ['event', 'namespace', 'instanceId', 'chainSha256', 'originalSha256', 'priorRecoverySha256', 'guards']) &&
    events[0].event === 'RECOVERY_RETRY_PREFLIGHT_VERIFIED' && events[0].namespace === namespace && events[0].instanceId === instanceId &&
    events[0].chainSha256 === chainSha256 && events[0].originalSha256 === originalSha256 &&
    events[0].priorRecoverySha256 === REVIEWED_RECOVERY_SHA256 && events[0].guards === 60 &&
    keys(events[1], ['event']) && events[1].event === 'RECOVERY_LOGIN_BEGIN' &&
    keys(events[2], ['event']) && events[2].event === 'RECOVERY_LIVE_READBACK_BEGIN');
  return events.length;
}
function assertPriorV2(raw, expected) {
  if (typeof raw !== 'string' || crypto.createHash('sha256').update(raw).digest('hex') !== REVIEWED_V2_SHA256) {
    throw Object.assign(new Error('RUN-09 retry refused: v2 journal SHA-256 differs from reviewed checkpoint.'), { code: 'RUN09_RETRY_V3_PROOF_INVALID' });
  }
  return { sha256: REVIEWED_V2_SHA256, events: assertPriorV2Events(raw.trim().split(/\r?\n/).map(JSON.parse), expected) };
}
module.exports = { assertPriorV2, assertPriorV2Events, REVIEWED_V2_SHA256 };
