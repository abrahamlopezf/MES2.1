'use strict';
const crypto = require('node:crypto');
const { REVIEWED_V2_SHA256 } = require('./run09-alternate-retry-proof.v3.cjs');
const { REVIEWED_RECOVERY_SHA256 } = require('./run09-alternate-retry-proof.v2.cjs');
const REVIEWED_V3_SHA256 = '06b5dade5139810d2b7270606253a44049567a7ff97d0e30ecce5471394781ed';
function assertPriorV3Events(events, { namespace, instanceId, chainSha256, originalSha256 }) {
  const check = ok => { if (!ok) throw Object.assign(new Error('RUN-09 retry refused: v3 journal differs from reviewed pre-dispatch checkpoint.'), { code: 'RUN09_RETRY_V4_PROOF_INVALID' }); };
  const keys = (object, expected) => object && Object.keys(object).sort().join('|') === [...expected].sort().join('|');
  check(Array.isArray(events) && events.length === 5 && keys(events[0], ['event', 'namespace', 'instanceId', 'chainSha256', 'originalSha256', 'priorRecoverySha256', 'priorV2Sha256', 'guards']) &&
    events[0].event === 'RECOVERY_RETRY_V3_PREFLIGHT_VERIFIED' && events[0].namespace === namespace && events[0].instanceId === instanceId &&
    events[0].chainSha256 === chainSha256 && events[0].originalSha256 === originalSha256 && events[0].priorRecoverySha256 === REVIEWED_RECOVERY_SHA256 &&
    events[0].priorV2Sha256 === REVIEWED_V2_SHA256 && events[0].guards === 60 &&
    keys(events[1], ['event']) && events[1].event === 'RECOVERY_LOGIN_BEGIN' &&
    keys(events[2], ['event']) && events[2].event === 'RECOVERY_LIVE_READBACK_BEGIN' &&
    keys(events[3], ['event', 'orderId', 'receiptCount', 'batchCount']) && events[3].event === 'RECOVERY_STATE_VERIFIED' &&
    Number.isSafeInteger(events[3].orderId) && events[3].orderId > 0 && events[3].receiptCount === 6 && events[3].batchCount === 3 &&
    keys(events[4], ['event']) && events[4].event === 'RECOVERY_MIX_BEGIN');
  return events.length;
}
function assertPriorV3(raw, expected) {
  if (typeof raw !== 'string' || crypto.createHash('sha256').update(raw).digest('hex') !== REVIEWED_V3_SHA256) {
    throw Object.assign(new Error('RUN-09 retry refused: v3 journal SHA-256 differs from reviewed checkpoint.'), { code: 'RUN09_RETRY_V4_PROOF_INVALID' });
  }
  return { sha256: REVIEWED_V3_SHA256, events: assertPriorV3Events(raw.trim().split(/\r?\n/).map(JSON.parse), expected) };
}
module.exports = { assertPriorV3, assertPriorV3Events, REVIEWED_V3_SHA256 };
