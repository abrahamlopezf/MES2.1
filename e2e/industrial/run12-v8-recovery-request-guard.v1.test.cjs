'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedRecoveryRequest, normalizeWriteRequest } = require('./run12-v8-recovery-request-guard.v1.cjs');

test('RUN-12 continuation allows only its exact UI mutation routes', () => {
  for (const request of [
    { method: 'POST', pathname: '/api/auth/login' },
    { method: 'POST', pathname: '/api/auth/authorize-extrusion-mix' },
    { method: 'POST', pathname: '/api/extrusion/mix/container-qr/validate' },
    { method: 'POST', pathname: '/api/extrusion/mix' },
    { method: 'POST', pathname: '/api/extrusion/queue/switch' },
    { method: 'POST', pathname: '/api/extrusion/racks' },
  ]) assert.equal(isAllowedRecoveryRequest(request), true, normalizeWriteRequest(request));
});

test('RUN-12 continuation blocks receipts, ODC, transfer receipt, QR writes and unknown mutations', () => {
  for (const request of [
    { method: 'POST', pathname: '/api/reception' },
    { method: 'POST', pathname: '/api/warehouse/consumption-orders' },
    { method: 'POST', pathname: '/api/warehouse/pti-extrusion-transfers/receive' },
    { method: 'POST', pathname: '/api/qr/batches' },
    { method: 'POST', pathname: '/api/qr/identity-requests' },
    { method: 'POST', pathname: '/api/extrusion/mixture-transition' },
    { method: 'DELETE', pathname: '/api/extrusion/mix-drafts/12' },
    { method: 'PATCH', pathname: '/api/extrusion/racks/22/weigh' },
  ]) assert.equal(isAllowedRecoveryRequest(request), false, normalizeWriteRequest(request));
});

test('RUN-12 continuation permits read-only preflight requests', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(isAllowedRecoveryRequest({ method, pathname: '/api/warehouse/consumption-orders/known' }), true);
  }
});
