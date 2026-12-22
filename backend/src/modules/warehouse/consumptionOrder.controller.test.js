'use strict';

process.env.APP_ENV = 'test';
process.env.NODE_ENV = 'test';
process.env.DB_TEST_PROFILE = 'disposable';
process.env.DB_TEST_NAME = 'sistema_enterprise_test_disposable';
process.env.DB_TEST_USER = 'traceflow_test_disposable_app';
process.env.DB_TEST_PASSWORD = require('node:crypto').randomBytes(32).toString('hex');
process.env.DB_TEST_INSTANCE_ID = '00000000-0000-4000-8000-000000000000';
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '5432';

const test = require('node:test');
const assert = require('node:assert/strict');
const consumptionOrderController = require('./consumptionOrder.controller');

for (const status of ['SURTIDA', 'CANCELADA', 'INVALIDA', undefined]) {
  test(`manual status endpoint rejects ${status || 'a missing status'} before database work`, async (t) => {
    const response = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    const { sequelize } = require('../../database/models');
    const consumptionOrderService = require('./consumptionOrder.service');
    const transactionSpy = t.mock.method(sequelize, 'transaction');
    const serviceSpy = t.mock.method(consumptionOrderService, 'updateOrderStatus');

    await consumptionOrderController.updateOrderStatus(
      { params: { uuid: 'order-uuid' }, body: { status }, user: { id: 7 } },
      response,
    );

    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.body, {
      error: 'Para surtir o cancelar una orden, utiliza el flujo correspondiente.',
    });
    assert.equal(transactionSpy.mock.callCount(), 0);
    assert.equal(serviceSpy.mock.callCount(), 0);
  });
}

test('manual status endpoint preserves the PREPARANDO transition', async (t) => {
  const { sequelize } = require('../../database/models');
  const consumptionOrderService = require('./consumptionOrder.service');
  const transaction = {
    committed: false,
    rolledBack: false,
    async commit() { this.committed = true; },
    async rollback() { this.rolledBack = true; },
  };
  const order = { uuid: 'order-uuid', status: 'PREPARANDO' };

  t.mock.method(sequelize, 'transaction', async () => transaction);
  const serviceCall = t.mock.method(consumptionOrderService, 'updateOrderStatus', async (...args) => {
    assert.deepEqual(args, ['order-uuid', 'PREPARANDO', 7, transaction]);
    return order;
  });

  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await consumptionOrderController.updateOrderStatus(
    { params: { uuid: 'order-uuid' }, body: { status: 'PREPARANDO' }, user: { id: 7 } },
    response,
  );

  assert.equal(serviceCall.mock.callCount(), 1);
  assert.equal(transaction.committed, true);
  assert.equal(transaction.rolledBack, false);
  assert.equal(response.statusCode, null);
  assert.equal(response.body, order);
});
