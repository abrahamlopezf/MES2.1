const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Op } = require('sequelize');
const models = require('../../database/models');
const consumptionOrderService = require('./consumptionOrder.service');
const controller = require('./consumptionOrder.controller');

const expectedOrders = [{ uuid: 'order-1' }];

async function invokeGetOrders(req, { error } = {}) {
  const originalGetOrders = consumptionOrderService.getOrders;
  let filters;
  const response = { statusCode: 200, body: undefined };
  const res = {
    status(statusCode) { response.statusCode = statusCode; return this; },
    json(body) { response.body = body; return this; },
  };
  consumptionOrderService.getOrders = async (receivedFilters) => {
    filters = receivedFilters;
    if (error) throw error;
    return expectedOrders;
  };
  try { await controller.getOrders(req, res); }
  finally { consumptionOrderService.getOrders = originalGetOrders; }
  return { filters, response };
}

test('GET /consumption-orders preserves filters, visibility scope and response', async (t) => {
  await t.test('global and warehouse administrators retain only requested filters', async (t) => {
    const roles = ['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_ALM', 'ADMIN_ALMACEN'];
    for (const role of roles) await t.test(role, async () => {
      const { filters, response } = await invokeGetOrders({ query: { status: 'PENDIENTE', area_id: '12', ignored: 'value' }, user: { id: 4, role: { code: role } } });
      assert.deepEqual(filters, { status: 'PENDIENTE', requesting_area_id: '12' });
      assert.equal(response.statusCode, 200);
      assert.equal(response.body, expectedOrders);
    });
  });

  await t.test('role string keeps the existing global administrator behavior', async () => {
    const { filters } = await invokeGetOrders({ query: { status: 'SURTIDA' }, user: { id: 9, role: 'ADMIN' } });
    assert.deepEqual(filters, { status: 'SURTIDA' });
  });

  await t.test('non-admin visibility includes the requester and resolved area', async () => {
    const { filters, response } = await invokeGetOrders({ query: { status: 'PENDIENTE', area_id: '8' }, user: { id: 31, areaId: 5, role: { code: 'SUP_ALM' } } });
    assert.deepEqual(filters, { status: 'PENDIENTE', requesting_area_id: '8', [Op.or]: [{ requested_by: 31 }, { requesting_area_id: 5 }] });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, expectedOrders);
  });

  await t.test('area lookup preserves its current fallback precedence', async (t) => {
    const cases = [
      [{ areaId: 5, area_id: 6, role: { area_id: 7, area: { id: 8 } } }, 5],
      [{ area_id: 6, role: { area_id: 7, area: { id: 8 } } }, 6],
      [{ role: { area_id: 7, area: { id: 8 } } }, 7],
      [{ role: { area: { id: 8 } } }, 8],
    ];
    for (const [user, expectedAreaId] of cases) await t.test(String(expectedAreaId), async () => {
      const { filters } = await invokeGetOrders({ query: {}, user: { id: 31, ...user } });
      assert.deepEqual(filters[Op.or], [{ requested_by: 31 }, { requesting_area_id: expectedAreaId }]);
    });
  });

  await t.test('user without an area sees only orders requested by that user', async () => {
    const { filters } = await invokeGetOrders({ query: {}, user: { id: 14, role: { code: 'SUPERVISOR' } } });
    assert.deepEqual(filters, { [Op.or]: [{ requested_by: 14 }] });
  });

  await t.test('falsy status and area filters remain omitted', async () => {
    const { filters } = await invokeGetOrders({ query: { status: '', area_id: 0 }, user: { id: 14, role: { code: 'ADMIN_ALM' } } });
    assert.deepEqual(filters, {});
  });

  await t.test('service errors keep the HTTP 500 response contract', async () => {
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const { response } = await invokeGetOrders({ query: {}, user: { id: 14, role: { code: 'ADMIN_ALM' } } }, { error: new Error('query failed') });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.body, { error: 'query failed' });
    } finally { console.error = originalConsoleError; }
  });
});

test('consumption order listing preserves the existing associations and sort order', async () => {
  const originalFindAll = models.ConsumptionOrder.findAll;
  const filters = { status: 'PENDIENTE' };
  const result = [];
  let options;
  models.ConsumptionOrder.findAll = async (receivedOptions) => { options = receivedOptions; return result; };
  try {
    const actual = await consumptionOrderService.getOrders(filters);
    assert.equal(actual, result);
  } finally { models.ConsumptionOrder.findAll = originalFindAll; }
  assert.deepEqual(options.where, filters);
  assert.deepEqual(options.include.map(({ model, as, attributes }) => ({ model, as, attributes })), [
    { model: models.User, as: 'requester', attributes: ['id', 'first_name', 'last_name', 'email'] },
    { model: models.User, as: 'resolver', attributes: ['id', 'first_name', 'last_name', 'email'] },
    { model: models.Area, as: 'requesting_area', attributes: ['id', 'name'] },
  ]);
  assert.deepEqual(options.order, [['created_at', 'DESC']]);
});
