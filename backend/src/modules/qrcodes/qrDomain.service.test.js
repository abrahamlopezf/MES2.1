'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const qrDomainService = require('./qrDomain.service');
const { assertQrStatus } = qrDomainService;

test('a missing QR reports a not-found domain status', async (t) => {

  await assert.rejects(
    async () => assertQrStatus(null, 'SYNTHETIC-QR', ['UNASSIGNED']),
    (error) => error.statusCode === 404 && error.code === 'QR_NOT_FOUND'
  );
});

test('an already-used QR reports a conflict so a reception retry cannot create another lot', async (t) => {

  await assert.rejects(
    async () => assertQrStatus({ status: 'ACTIVE' }, 'SYNTHETIC-QR', ['GENERATED', 'UNASSIGNED', 'ASSIGNED']),
    (error) => error.statusCode === 409 && error.code === 'QR_STATUS_NOT_ALLOWED'
  );
});

test('activation accepts traceability Spanish states without rewriting their operational state', async () => {
  for (const status of ['GENERADO', 'DISPONIBLE']) {
    let saved = false;
    const qr = { status, async save() { saved = true; } };
    await qrDomainService.activateQr(qr);
    assert.equal(qr.status, status);
    assert.equal(saved, false);
  }
});

test('activation retains the legacy English transition', async () => {
  let saved = false;
  const qr = { status: 'UNASSIGNED', async save() { saved = true; } };
  await qrDomainService.activateQr(qr);
  assert.equal(qr.status, 'ACTIVE');
  assert.equal(saved, true);
});
