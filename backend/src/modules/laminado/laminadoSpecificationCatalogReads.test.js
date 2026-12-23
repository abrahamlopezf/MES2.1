'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findCatalogMasterSpecifications,
  findCatalogMasterSpecificationById,
} = require('./laminadoSpecificationCatalogReads');

test('Laminado catalog reads always scope the canonical master', async () => {
  let received;
  const expected = [{ id: 3, is_catalog_master: true }];
  const Model = { findAll: async (options) => { received = options; return expected; } };

  const result = await findCatalogMasterSpecifications(Model, {
    where: { is_catalog_master: false, area: 'LAMINADO' },
    order: [['code', 'ASC']],
  });

  assert.equal(result, expected);
  assert.deepEqual(received.where, { is_catalog_master: true, area: 'LAMINADO' });
  assert.deepEqual(received.order, [['code', 'ASC']]);
});

test('Laminado operational reads require an active canonical master', async () => {
  let received;
  const expected = [{ id: 4, is_catalog_master: true, is_active: true }];
  const Model = { findAll: async (options) => { received = options; return expected; } };

  const result = await findCatalogMasterSpecifications(Model, {
    activeOnly: true,
    where: { is_catalog_master: false, is_active: false },
    transaction: { id: 'tx' },
  });

  assert.equal(result, expected);
  assert.deepEqual(received.where, { is_catalog_master: true, is_active: true });
  assert.deepEqual(received.transaction, { id: 'tx' });
});

test('Laminado specification lookups by ID cannot expose non-master records', async () => {
  let received;
  const expected = { id: 2, is_catalog_master: true, is_active: true };
  const Model = { findOne: async (options) => { received = options; return expected; } };

  const result = await findCatalogMasterSpecificationById(Model, 2, {
    where: { is_catalog_master: false },
    activeOnly: true,
    transaction: { id: 'tx' },
  });

  assert.equal(result, expected);
  assert.deepEqual(received.where, { is_catalog_master: true, id: 2, is_active: true });
  assert.deepEqual(received.transaction, { id: 'tx' });
});
