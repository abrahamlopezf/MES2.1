'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const models = require('../../../database/models');
const extrusionService = require('../extrusion.service');

test('extrusion WIP read projects only the fields needed by its response', async () => {
  const originals = {
    areaFindOne: models.Area.findOne,
    wipFindAll: models.WipInventory.findAll,
    preparationFindAll: models.ProcessPreparation.findAll,
  };
  const preparationReads = [];
  models.Area.findOne = async () => ({ id: 71 });
  models.WipInventory.findAll = async () => [];
  models.ProcessPreparation.findAll = async (options) => {
    preparationReads.push(options);
    return [];
  };

  try {
    const standard = await extrusionService.getExtrusionWip();
    const financial = await extrusionService.getExtrusionWip({ includeFinancials: true });

    assert.equal(standard.area_id, 71);
    assert.deepEqual(standard.items, []);
    assert.deepEqual(standard.mixtures, []);
    assert.equal(financial.mixtures_total_value, 0);
    assert.deepEqual(preparationReads[0].attributes, [
      'id', 'folio', 'formula_id', 'prepared_at', 'to_area_id', 'total_quantity',
      'status', 'remaining_quantity_kg',
    ]);
    assert.deepEqual(preparationReads[1].attributes, [
      'id', 'folio', 'formula_id', 'prepared_at', 'to_area_id', 'total_quantity',
      'status', 'remaining_quantity_kg', 'transformed_cost_per_kg',
    ]);
    assert.deepEqual(preparationReads[0].include[0].attributes, ['id', 'name']);
    assert.deepEqual(preparationReads[1].include[0].attributes, ['id', 'name']);
  } finally {
    models.Area.findOne = originals.areaFindOne;
    models.WipInventory.findAll = originals.wipFindAll;
    models.ProcessPreparation.findAll = originals.preparationFindAll;
  }
});
