'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedDuringForcedPasswordChange } = require('./forcedPasswordChangePolicy');

test('forced password flow allows only password change, logout, and current-user read', () => {
  assert.equal(isAllowedDuringForcedPasswordChange({ method: 'POST', originalUrl: '/api/auth/change-password' }), true);
  assert.equal(isAllowedDuringForcedPasswordChange({ method: 'POST', originalUrl: '/api/auth/logout' }), true);
  assert.equal(isAllowedDuringForcedPasswordChange({ method: 'GET', originalUrl: '/api/auth/me' }), true);
});

test('forced password flow rejects all other routes and methods', () => {
  for (const request of [
    { method: 'GET', originalUrl: '/api/users' },
    { method: 'GET', originalUrl: '/api/auth/change-password' },
    { method: 'GET', originalUrl: '/api/auth/logout' },
    { method: 'POST', originalUrl: '/api/auth/reset-password' },
    { method: 'GET', originalUrl: '/api/auth/change-password-evil' },
    { method: 'GET', originalUrl: '/api/auth/me/extra' },
  ]) {
    assert.equal(isAllowedDuringForcedPasswordChange(request), false, `${request.method} ${request.originalUrl}`);
  }
});

test('forced password allowlist ignores query strings and a trailing slash', () => {
  assert.equal(isAllowedDuringForcedPasswordChange({ method: 'POST', originalUrl: '/api/auth/change-password/?next=/users' }), true);
});
