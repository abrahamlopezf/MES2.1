'use strict';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_WRITES = new Set([
  'POST /api/auth/login',
  'POST /api/auth/authorize-extrusion-mix',
  'POST /api/extrusion/mix/container-qr/validate',
  'POST /api/extrusion/mix',
  'POST /api/extrusion/queue/switch',
  'POST /api/extrusion/racks',
]);

function normalizeWriteRequest({ method, pathname } = {}) {
  return `${String(method || '').trim().toUpperCase()} ${String(pathname || '').split('?')[0]}`;
}

function isAllowedRecoveryRequest({ method, pathname } = {}) {
  const normalizedMethod = String(method || '').trim().toUpperCase();
  if (SAFE_METHODS.has(normalizedMethod)) return true;
  return ALLOWED_WRITES.has(normalizeWriteRequest({ method: normalizedMethod, pathname }));
}

module.exports = { SAFE_METHODS, ALLOWED_WRITES, normalizeWriteRequest, isAllowedRecoveryRequest };
