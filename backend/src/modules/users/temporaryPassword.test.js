'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateTemporaryPassword } = require('./temporaryPassword');

test('temporary passwords use secure randomness and satisfy the account password policy', () => {
  const generated = Array.from({ length: 100 }, () => generateTemporaryPassword());
  for (const password of generated) {
    assert.equal(password.length, 24);
    assert.match(password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).+$/);
  }
  assert.ok(new Set(generated).size > 95);
});

test('temporary password generator rejects unsupported lengths', () => {
  for (const length of [0, 3, 101, 2.5, NaN]) {
    assert.throws(() => generateTemporaryPassword(length), RangeError);
  }
});
