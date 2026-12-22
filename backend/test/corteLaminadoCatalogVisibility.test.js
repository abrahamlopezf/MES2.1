'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Corte demand selectors expose only active Laminado catalog masters', async (t) => {
  const models = require('../src/database/models');
  const corte = require('../src/modules/corte/corte.service');
  const originals = {
    rollFindAll: models.ViajeroRoll.findAll,
    reservationFindAll: models.CorteLaminadoOrderItem.findAll,
    specFindAll: models.LaminadoSpecification.findAll,
  };
  t.after(() => {
    models.ViajeroRoll.findAll = originals.rollFindAll;
    models.CorteLaminadoOrderItem.findAll = originals.reservationFindAll;
    models.LaminadoSpecification.findAll = originals.specFindAll;
  });

  const records = [
    { id: 2, code: 'TEST_ONLY_HIDDEN_ACTIVE', is_active: true, is_catalog_master: false },
    { id: 3, code: 'TEST_ONLY_VISIBLE_MASTER', is_active: true, is_catalog_master: true },
  ];
  models.ViajeroRoll.findAll = async () => [];
  models.CorteLaminadoOrderItem.findAll = async () => [];

  for (const read of [
    () => corte.getDemandOptions({}),
    () => corte.getProcessDemandOptions('LAMINADO'),
  ]) {
    let received;
    models.LaminadoSpecification.findAll = async (options) => {
      received = options;
      return records.filter((row) => row.is_active === options.where.is_active &&
        row.is_catalog_master === options.where.is_catalog_master);
    };

    const result = await read();

    assert.deepEqual(received.where, { is_catalog_master: true, is_active: true });
    assert.deepEqual(result.map((row) => row.id), [3]);
  }
});

test('Corte order readbacks do not join a hidden non-master Laminado specification', async (t) => {
  const models = require('../src/database/models');
  const corte = require('../src/modules/corte/corte.service');
  const originals = {
    orderFindAll: models.CorteLaminadoOrder.findAll,
    rollFindAll: models.ViajeroRoll.findAll,
    reservationFindAll: models.CorteLaminadoOrderItem.findAll,
  };
  t.after(() => {
    models.CorteLaminadoOrder.findAll = originals.orderFindAll;
    models.ViajeroRoll.findAll = originals.rollFindAll;
    models.CorteLaminadoOrderItem.findAll = originals.reservationFindAll;
  });

  const captured = [];
  models.CorteLaminadoOrder.findAll = async (options) => { captured.push(options); return []; };
  models.ViajeroRoll.findAll = async () => [];
  models.CorteLaminadoOrderItem.findAll = async () => [];

  await corte.listOrders({});
  await corte.listProcessOrders({ destinationAreaCode: 'LAMINADO' });

  assert.equal(captured.length, 2);
  for (const options of captured) {
    const include = options.include.find((entry) => entry.as === 'targetSpecification');
    assert.deepEqual(include.where, { is_catalog_master: true });
    assert.equal(include.required, false);
  }
});
