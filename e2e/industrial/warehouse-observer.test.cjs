'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseWarehouseObserverCredential,
  validateWarehouseObserverIdentity,
} = require('./warehouse-observer.cjs');

const accounts = [
  'Rol: SUP_ALM\nÁrea: QA TEST_ONLY Almacén (ALMACEN)\nÁrea (código): ALMACEN\nUsuario: qa_release_supervisor_almacen\nContraseña local vigente: observer-secret',
  'Rol: ADMIN_TELARES\nÁrea (código): TELARES\nUsuario: qa_release_admin_telares\nContraseña local vigente: other-secret',
].join('\n\n');

function authBody(overrides = {}) {
  return {
    success: true,
    data: {
      id: 41,
      role: { code: 'SUP_ALM' },
      area: { id: 7, code: 'ALMACEN' },
      permissions: ['inventory.view', 'warehouse.read'],
      ...overrides,
    },
  };
}

test('observer credential parser selects only the SUP_ALM ALMACEN block', () => {
  const account = parseWarehouseObserverCredential(accounts);
  assert.equal(account.role, 'SUP_ALM');
  assert.equal(account.area, 'ALMACEN');
  assert.equal(account.username, 'qa_release_supervisor_almacen');
  assert.equal(account.password, 'observer-secret');
});

test('observer credentials fail closed for absent, duplicate, or wrong-area SUP_ALM records', () => {
  assert.throws(() => parseWarehouseObserverCredential(accounts.replace(/Rol: SUP_ALM[\s\S]*?(?=\n\n|$)/, '')), /exactly one SUP_ALM/);
  assert.throws(() => parseWarehouseObserverCredential(accounts + '\n\n' + accounts.split('\n\n')[0]), /exactly one SUP_ALM/);
  assert.throws(() => parseWarehouseObserverCredential(accounts.replace('Área (código): ALMACEN', 'Área (código): TELARES')), /unexpected area/);
});

test('observer status and exact identity must pass before inventory or lot GETs', () => {
  const accepted = validateWarehouseObserverIdentity(200, authBody(), 7);
  assert.equal(accepted.valid, true);
  assert.deepEqual(accepted.authorization, {
    role: 'SUP_ALM', area: 'ALMACEN', areaId: 7,
    inventory_read: true, lots_read: true, lot_details_read: true,
    relevant_permissions: ['inventory.view', 'warehouse.read'],
  });

  assert.equal(validateWarehouseObserverIdentity(403, authBody(), 7).reason, 'AUTH_ME_HTTP_STATUS');
  assert.equal(validateWarehouseObserverIdentity(200, authBody({ role: { code: 'ADMIN_ALM' } }), 7).reason, 'OBSERVER_IDENTITY_MISMATCH');
  assert.equal(validateWarehouseObserverIdentity(200, authBody({ area: { id: 8, code: 'ALMACEN' } }), 7).reason, 'OBSERVER_IDENTITY_MISMATCH');
  assert.equal(validateWarehouseObserverIdentity(200, authBody({ permissions: ['lotes.view'] }), 7).reason, 'INVENTORY_READ_PERMISSION_MISSING');
  assert.equal(validateWarehouseObserverIdentity(200, authBody({ permissions: ['inventory.view', 'lotes.view'] }), 7).valid, true);
  assert.equal(validateWarehouseObserverIdentity(200, authBody({ permissions: [] }), 7).reason, 'INVENTORY_READ_PERMISSION_MISSING');
});
