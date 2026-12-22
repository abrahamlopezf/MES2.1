'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');

test('only the owner of an open current shift without pending handoff may run', () => {
  const shift = { id: 12, supervisor_id: 42, status: 'ABIERTO', is_expired: false, handoff_ready_at: null };
  assert.equal(ownsActiveSession(shift, 42), true);
  for (const invalid of [null, { ...shift, supervisor_id: 43 }, { ...shift, status: 'CERRADO' },
    { ...shift, is_expired: true }, { ...shift, is_expired: undefined }, { ...shift, handoff_ready_at: '2026-12-15' }]) {
    assert.equal(ownsActiveSession(invalid, 42), false);
  }
  assert.equal(ownsActiveSession(shift, 0), false);
});
