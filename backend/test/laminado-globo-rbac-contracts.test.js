'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const laminadoRouter = require('../src/modules/laminado/laminado.routes');
const globoRouter = require('../src/modules/globo/globo.routes');

const findRouteGuard = (router, method, routePath) => {
  const layer = router.stack.find(
    (entry) => entry.route?.path === routePath && entry.route.methods?.[method.toLowerCase()]
  );
  assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe estar registrada`);
  // First handler in route stack is the role guard (before controller arrow fn)
  return layer.route.stack[0].handle;
};

const invokeGuard = (guard, roleCode) => {
  let statusCode = null;
  let body = null;
  let calledNext = false;
  const req = { user: { id: 1, role: { code: roleCode } } };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  guard(req, res, () => {
    calledNext = true;
  });
  return { calledNext, statusCode, body };
};

test('Laminado RBAC: catálogo editable solo por ADMIN_LAMINADO/globales; operación y pesaje de merma aislados a Laminado', () => {
  const createSpecGuard = findRouteGuard(laminadoRouter, 'post', '/specifications');
  const weighScrapGuard = findRouteGuard(laminadoRouter, 'patch', '/wip/scrap-logs/:id/weigh');
  const assessGuard = findRouteGuard(laminadoRouter, 'post', '/wip/assess-roll');

  assert.equal(invokeGuard(createSpecGuard, 'ADMIN_LAMINADO').calledNext, true);
  assert.equal(invokeGuard(createSpecGuard, 'SUPERADMIN').calledNext, true);
  assert.equal(invokeGuard(createSpecGuard, 'SUPERVISOR_LAMINADO').statusCode, 403);
  assert.equal(invokeGuard(createSpecGuard, 'ADMIN_GLOBO').statusCode, 403);

  assert.equal(invokeGuard(weighScrapGuard, 'OPERADOR_LAMINADO').calledNext, true);
  assert.equal(invokeGuard(weighScrapGuard, 'SUPERVISOR_LAMINADO').calledNext, true);
  assert.equal(invokeGuard(weighScrapGuard, 'OPERADOR_TELARES').statusCode, 403);

  assert.equal(invokeGuard(assessGuard, 'SUPERVISOR_LAMINADO').calledNext, true);
  assert.equal(invokeGuard(assessGuard, 'OPERADOR_LAMINADO').statusCode, 403);
});

test('Globo/Liner RBAC: catálogo editable solo por ADMIN_GLOBO/globales; operación y pesaje de merma aislados a Globo', () => {
  const createSpecGuard = findRouteGuard(globoRouter, 'post', '/specifications');
  const weighScrapGuard = findRouteGuard(globoRouter, 'patch', '/wip/scrap-logs/:id/weigh');
  const createOdcGuard = findRouteGuard(globoRouter, 'post', '/wip/create-odc');

  assert.equal(invokeGuard(createSpecGuard, 'ADMIN_GLOBO').calledNext, true);
  assert.equal(invokeGuard(createSpecGuard, 'SUPERADMIN').calledNext, true);
  assert.equal(invokeGuard(createSpecGuard, 'SUPERVISOR_GLOBO').statusCode, 403);
  assert.equal(invokeGuard(createSpecGuard, 'ADMIN_LAMINADO').statusCode, 403);

  assert.equal(invokeGuard(weighScrapGuard, 'OPERADOR_GLOBO').calledNext, true);
  assert.equal(invokeGuard(weighScrapGuard, 'SUPERVISOR_GLOBO').calledNext, true);
  assert.equal(invokeGuard(weighScrapGuard, 'ADMIN_EXT').statusCode, 403);

  assert.equal(invokeGuard(createOdcGuard, 'SUPERVISOR_GLOBO').calledNext, true);
  assert.equal(invokeGuard(createOdcGuard, 'OPERADOR_GLOBO').statusCode, 403);
});
