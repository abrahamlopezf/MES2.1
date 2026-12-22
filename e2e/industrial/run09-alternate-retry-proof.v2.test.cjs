'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPriorRecovery, assertPriorRecoveryEvents } = require('./run09-alternate-retry-proof.v2.cjs');
const expected = { namespace: 'namespace', instanceId: 'instance', chainSha256: 'chain', originalSha256: 'original' };
function events() { return [
  { event: 'RECOVERY_PREFLIGHT_VERIFIED', ...expected, guards: 60 },
  { event: 'RECOVERY_LOGIN_BEGIN' }, { event: 'RECOVERY_LIVE_READBACK_BEGIN' },
]; }
test('accepts the exact pre-dispatch structure only', () => {
  assert.equal(assertPriorRecoveryEvents(events(), expected), 3);
  for (const alter of [e => e.push({ event: 'UI_WRITE_DISPATCH_ARMED' }), e => { e[1].operation = 'MIX'; },
    e => { e[0].namespace = 'other'; }, e => { e[0].guards = 59; }, e => e.pop()]) {
    const copy = events(); alter(copy); assert.throws(() => assertPriorRecoveryEvents(copy, expected));
  }
});
test('rejects even well-formed journals without the reviewed digest', () => {
  assert.throws(() => assertPriorRecovery(events().map(JSON.stringify).join('\n') + '\n', expected), /SHA-256/);
});
