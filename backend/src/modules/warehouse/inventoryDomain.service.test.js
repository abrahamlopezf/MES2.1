'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const modelPath = require.resolve('../../database/models');
const previousModelModule = require.cache[modelPath];
const Inventory = {
  sequelize: { query: null },
  findOne: null,
  create: null,
};
const Lote = { create: null };
require.cache[modelPath] = {
  id: modelPath,
  filename: modelPath,
  loaded: true,
  exports: { Inventory, Lote, InventoryMovement: {}, TipoBaja: {} },
};
const inventoryDomainService = require('./inventoryDomain.service');

test('receiveLote actualiza el saldo consolidado con un incremento atómico', async (t) => {
  const originals = {
    query: Inventory.sequelize.query,
    findOne: Inventory.findOne,
    create: Inventory.create,
    loteCreate: Lote.create,
  };
  const transaction = { id: 'receive-lote-test' };
  const expectedInventory = { uuid: 'inventory-uuid' };
  let queryOptions;
  let findOptions;

  t.after(() => {
    if (previousModelModule) require.cache[modelPath] = previousModelModule;
    else delete require.cache[modelPath];
    Inventory.sequelize.query = originals.query;
    Inventory.findOne = originals.findOne;
    Inventory.create = originals.create;
    Lote.create = originals.loteCreate;
  });

  Inventory.sequelize.query = async (sql, options) => {
    queryOptions = { sql, options };
    return [[], {}];
  };
  Inventory.findOne = async (options) => {
    findOptions = options;
    return expectedInventory;
  };
  Inventory.create = async () => {
    throw new Error('receiveLote no debe hacer read-then-create del saldo agregado.');
  };
  Lote.create = async () => ({ id: 42 });

  const result = await inventoryDomainService.receiveLote({
    material_id: 71,
    user_id: 9,
    quantity: '1.250',
    folio: 'TEST_ONLY_ATOMIC_RECEIPT',
  }, transaction);

  assert.match(queryOptions.sql, /ON CONFLICT\s*\(material_id\)\s*DO UPDATE/i);
  assert.match(queryOptions.sql, /inventories\.amount\s*\+\s*EXCLUDED\.amount/i);
  assert.equal(queryOptions.options.transaction, transaction);
  assert.equal(queryOptions.options.replacements.materialId, 71);
  assert.equal(queryOptions.options.replacements.amount, 1.25);
  assert.equal(findOptions.where.material_id, 71);
  assert.equal(findOptions.transaction, transaction);
  assert.equal(result.inventory, expectedInventory);
});
