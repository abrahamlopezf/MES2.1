'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPriorV3, assertPriorV3Events } = require('./run09-alternate-retry-proof.v4.cjs');
const { REVIEWED_RECOVERY_SHA256 } = require('./run09-alternate-retry-proof.v2.cjs');
const { REVIEWED_V2_SHA256 } = require('./run09-alternate-retry-proof.v3.cjs');
const expected = { namespace: 'namespace', instanceId: 'instance', chainSha256: 'chain', originalSha256: 'original' };
function events() { return [
  { event: 'RECOVERY_RETRY_V3_PREFLIGHT_VERIFIED', ...expected, priorRecoverySha256: REVIEWED_RECOVERY_SHA256, priorV2Sha256: REVIEWED_V2_SHA256, guards: 60 },
  { event: 'RECOVERY_LOGIN_BEGIN' }, { event: 'RECOVERY_LIVE_READBACK_BEGIN' },
  { event: 'RECOVERY_STATE_VERIFIED', orderId: 17, receiptCount: 6, batchCount: 3 }, { event: 'RECOVERY_MIX_BEGIN' },
]; }
test('only the reviewed linked pre-dispatch v3 checkpoint is eligible', () => {
  assert.equal(assertPriorV3Events(events(), expected), 5);
  for (const alter of [e => e.push({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }), e => { e[0].priorV2Sha256 = 'other'; },
    e => { e[3].receiptCount = 5; }, e => { e[4].operation = 'MIX'; }, e => e.pop()]) {
    const copy = events(); alter(copy); assert.throws(() => assertPriorV3Events(copy, expected));
  }
  assert.throws(() => assertPriorV3(events().map(JSON.stringify).join('\n') + '\n', expected), /SHA-256/);
});
