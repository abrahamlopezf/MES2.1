'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRequest } = require('./industrial-qr-batch-run09-15.v2.cjs');
const key = '01234567-89ab-4cde-8fab-0123456789ab';
test('new QR requests are exact and run-bound', () => {
  const input = { runId: 'RUN-09', namespace: 'TEST_ONLY:TF-RUN-09-' + key, area: 'EXTRUSION', quantity: 2, label: 'drain racks' };
  assert.equal(assertRequest(input).quantity, 2);
  assert.throws(() => assertRequest({ ...input, quantity: 3 }));
  assert.throws(() => assertRequest({ ...input, area: 'TELARES' }));
  assert.throws(() => assertRequest({ ...input, namespace: 'TEST_ONLY:TF-RUN-15-' + key }));
});
test('RUN-15 only permits one TELARES output QR', () => {
  const input = { runId: 'RUN-15', namespace: 'TEST_ONLY:TF-RUN-15-' + key, area: 'TELARES', quantity: 1, label: 'roll output' };
  assert.equal(assertRequest(input).area_code, 'TELARES');
  assert.throws(() => assertRequest({ ...input, label: 'other' }));
});
