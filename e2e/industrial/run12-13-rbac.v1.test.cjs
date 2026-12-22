'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertSealedMaterial, assertAuthMe, assertGlobalQrActor, apiGet } = require('./run12-13-mix-preparation.v1.cjs');

const sealed = { internal_code: 'TEST-ONLY-M01', name: 'TEST_ONLY material', description: 'CATALOG-NAMESPACE material 01' };
const chain = { document: { extensionEvidence: { insertedRecordIds: { materialIds: [31] }, fixtureCatalog: { materials: [sealed] } } } };
const material = { ...sealed, id: 31, is_active: true };
const scenario = { catalogNamespace: 'CATALOG-NAMESPACE' };

test('material provenance compares exact sealed catalog fields, without requiring a description marker', () => {
  assert.equal(assertSealedMaterial(material, 31, scenario, chain), sealed);
  for (const changed of [{ name: 'different' }, { internal_code: 'OTHER' }, { description: 'different' }, { is_active: false }, { id: 32 }]) {
    assert.throws(() => assertSealedMaterial({ ...material, ...changed }, 31, scenario, chain), { code: 'MIXPREP_MATERIAL_PROVENANCE_MISMATCH' });
  }
  assert.throws(() => assertSealedMaterial(material, 32, scenario, chain), { code: 'MIXPREP_MATERIAL_PROVENANCE_MISMATCH' });
});

test('actor checks use effective permissions and exact area', () => {
  const user = { id: 7, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { id: 2, code: 'EXTRUSION' }, permissions: ['qr.read'] };
  assert.equal(assertAuthMe(user, 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']).userId, 7);
  assert.throws(() => assertAuthMe({ ...user, permissions: [] }, 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']), { code: 'MIXPREP_EFFECTIVE_PERMISSION_MISSING' });
  assert.throws(() => assertAuthMe(user, 'SUP_ALM', 'ALMACEN', []), { code: 'MIXPREP_EFFECTIVE_PERMISSION_MISSING' });
});

test('global QR creation requires an unscoped authorized actor and an effective creation permission', () => {
  const user = { id: 9, role: { code: 'SUPERADMIN' }, area: null, permissions: ['qr.create'] };
  assert.equal(assertGlobalQrActor(user).userId, 9);
  assert.throws(() => assertGlobalQrActor({ ...user, permissions: ['qr.read'] }), { code: 'MIXPREP_GLOBAL_QR_ACTOR_INVALID' });
  assert.throws(() => assertGlobalQrActor({ ...user, area: { code: 'ALMACEN' } }), { code: 'MIXPREP_GLOBAL_QR_ACTOR_INVALID' });
  assert.throws(() => assertGlobalQrActor({ ...user, role: { code: 'ADMIN_ALM' } }), { code: 'MIXPREP_GLOBAL_QR_ACTOR_INVALID' });
});

test('readbacks refuse an unauthorized UI origin before evaluation', async () => {
  let called = false;
  const page = { url: () => 'http://127.0.0.1:5173/', evaluate: async () => { called = true; } };
  await assert.rejects(apiGet(page, '/api/auth/me'), { code: 'MIXPREP_GET_SCOPE_INVALID' });
  assert.equal(called, false);
});
