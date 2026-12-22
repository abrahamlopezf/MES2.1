'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const permissionMiddleware = require('./permission.middleware');

function invoke(permission, user) {
  let nextCalls = 0;
  let statusCode = null;
  let responseBody = null;
  const response = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return this; },
  };
  permissionMiddleware(permission)({ user }, response, () => { nextCalls += 1; });
  return { nextCalls, statusCode, responseBody };
}

test('ADMIN_ALM catalog grants authorize only the matching granular permission', () => {
  assert.deepEqual(invoke('materials.create', {
    role: { code: 'ADMIN_ALM', area_id: 1 }, permissions: ['materials.create'],
  }), { nextCalls: 1, statusCode: null, responseBody: null });

  const denied = invoke('materials.delete', {
    role: { code: 'ADMIN_ALM', area_id: 1 }, permissions: ['materials.create'],
  });
  assert.equal(denied.nextCalls, 0);
  assert.equal(denied.statusCode, 403);
});

test('catalog grants do not give WAREHOUSEMAN unrelated mutation authority', () => {
  const denied = invoke('materials.create', {
    role: { code: 'WAREHOUSEMAN', area_id: 1 }, permissions: ['inventory.view', 'warehouse.read'],
  });
  assert.equal(denied.nextCalls, 0);
  assert.equal(denied.statusCode, 403);
});

test('existing global administrator bypass remains unchanged', () => {
  assert.equal(invoke('materials.create', {
    role: { code: 'ADMIN_GENERAL' }, permissions: [],
  }).nextCalls, 1);
});
