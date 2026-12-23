'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const servicePath = require.resolve('./warehouse.service');
const controllerPath = require.resolve('./warehouse.controller');
const originalLoad = Module._load;
let queryOptions;
let countResult = 0;
let countError;
const materialConsumption = {
  count: async (options) => {
    queryOptions = options;
    if (countError) throw countError;
    return countResult;
  }
};
const modelStubs = {
  MaterialConsumption: materialConsumption,
  Inventory: {},
  Material: {},
  Lote: {},
  User: {},
  Ranking: {},
  MaterialUnit: {}
};

Module._load = function loadWarehouseDependencies(request, parent, isMain) {
  if (parent?.filename === servicePath) {
    if (request === '../../database/models') return modelStubs;
    if (request === './consumptionPackageAllocator') return {};
    if (request === '../materials/materialEquivalence') return { getActiveEquivalentMaterialIdsByName: async () => [] };
    if (request === '../../shared/security/accessRules') return {};
    if (request === './inventoryDomain.service') return {};
  }
  if (parent?.filename === controllerPath) {
    if (request === './warehouse.service') return warehouseService;
    if (request === './warehouseReport.service' || request === './printer/warehouseReportsPdf') return {};
    if (request === '../../shared/responses/apiResponse') return { successResponse() {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let warehouseService;
let warehouseController;
try {
  warehouseService = require(servicePath);
  warehouseController = require(controllerPath);
} finally {
  Module._load = originalLoad;
}

async function callEndpoint(next = () => {}) {
  const response = {
    statusCode: undefined,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
  await warehouseController.getNextConsumptionOrderNumber({}, response, next);
  return response;
}

function currentPrefix() {
  const now = new Date();
  return `VAL-MNL-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}-`;
}

test('GET next consumption number preserves the empty-month query and HTTP response', async () => {
  queryOptions = undefined;
  countResult = 0;
  countError = undefined;

  const response = await callEndpoint();
  const { Op } = require('sequelize');
  const prefix = currentPrefix();

  assert.deepEqual(queryOptions, {
    where: { order_number: { [Op.like]: `${prefix}%` } }
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true, order_number: `${prefix}001` });
});

test('GET next consumption number preserves count plus one and three digit padding', async () => {
  countResult = 41;
  countError = undefined;

  const response = await callEndpoint();

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true, order_number: `${currentPrefix()}042` });
});

test('GET next consumption number forwards ORM errors to the existing error handler', async () => {
  const error = new Error('count failed');
  let forwarded;
  countError = error;

  const response = await callEndpoint((received) => { forwarded = received; });

  assert.strictEqual(forwarded, error);
  assert.equal(response.statusCode, undefined);
  assert.equal(response.body, undefined);
});
