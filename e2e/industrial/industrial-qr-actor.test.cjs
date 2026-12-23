'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectIndustrialQrActor, assertIndustrialQrActor, assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');

test('global QR actor selection is unique and live permissions are required', () => {
  const fixtureSecret = require('node:crypto').randomBytes(24).toString('hex');
  const superadmin = { role: 'SUPERADMIN', area: null, username: 'qa_super', password: fixtureSecret };
  const admin = { role: 'ADMIN_GENERAL', area: null, username: 'qa_admin', password: fixtureSecret };
  assert.equal(selectIndustrialQrActor([admin, superadmin]), superadmin);
  assert.throws(() => selectIndustrialQrActor([superadmin, { ...superadmin }]), /unique/);
  assert.deepEqual(assertIndustrialQrActor({ id: 1, role: { code: 'SUPERADMIN' }, permissions: ['qr.create'] }, 'SUPERADMIN'),
    { role: 'SUPERADMIN', area: null, permission: 'qr.create' });
  assert.throws(() => assertIndustrialQrActor({ id: 1, role: { code: 'SUPERADMIN' }, permissions: [] }, 'SUPERADMIN'), /permission/);
  assert.throws(() => assertIndustrialQrActor({ id: 1, role: { code: 'ADMIN_ALM' }, area: { code: 'ALMACEN' }, permissions: ['qr.create'] }, 'SUPERADMIN'), /permission/);
});

test('warehouse QR actor must prove its own area and generation permission', () => {
  const user = { id: 2, role: { code: 'ADMIN_ALM' }, area: { code: 'ALMACEN' }, permissions: ['qr.generate'] };
  assert.deepEqual(assertWarehouseIndustrialQrActor(user), { role: 'ADMIN_ALM', area: 'ALMACEN', permission: 'qr.generate' });
  assert.throws(() => assertWarehouseIndustrialQrActor({ ...user, area: { code: 'EXTRUSION' } }), /permission/);
  assert.throws(() => assertWarehouseIndustrialQrActor({ ...user, permissions: ['qr.read'] }), /permission/);
});
