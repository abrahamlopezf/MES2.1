'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPriorV2, assertPriorV2Events } = require('./run09-alternate-retry-proof.v3.cjs');
const { REVIEWED_RECOVERY_SHA256 } = require('./run09-alternate-retry-proof.v2.cjs');
const expected = { namespace: 'namespace', instanceId: 'instance', chainSha256: 'chain', originalSha256: 'original' };
function events() { return [
  { event: 'RECOVERY_RETRY_PREFLIGHT_VERIFIED', ...expected, priorRecoverySha256: REVIEWED_RECOVERY_SHA256, guards: 60 },
  { event: 'RECOVERY_LOGIN_BEGIN' }, { event: 'RECOVERY_LIVE_READBACK_BEGIN' },
]; }
test('requires precisely the linked pre-dispatch v2 checkpoint', () => {
  assert.equal(assertPriorV2Events(events(), expected), 3);
  for (const alter of [e => e.push({ event: 'RECOVERY_MIX_BEGIN' }), e => { e[0].priorRecoverySha256 = 'other'; },
    e => { e[1].operation = 'MIX'; }, e => { e[0].guards = 59; }, e => e.pop()]) {
    const copy = events(); alter(copy); assert.throws(() => assertPriorV2Events(copy, expected));
  }
  assert.throws(() => assertPriorV2(events().map(JSON.stringify).join('\n') + '\n', expected), /SHA-256/);
});
