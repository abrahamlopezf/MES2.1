'use strict';

const FORCED_PASSWORD_ALLOWED_ACTIONS = new Set([
  'POST /api/auth/change-password',
  'POST /api/auth/logout',
  'GET /api/auth/me',
]);

function isAllowedDuringForcedPasswordChange(req) {
  const method = String(req?.method || '').trim().toUpperCase();
  const rawPath = String(req?.originalUrl || req?.url || req?.path || '').trim();
  const pathname = rawPath.split('?')[0].replace(/\/+$/, '') || '/';
  return FORCED_PASSWORD_ALLOWED_ACTIONS.has(`${method} ${pathname}`);
}

module.exports = { isAllowedDuringForcedPasswordChange };
