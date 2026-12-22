'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const models = require('../../../database/models');
const extrusionService = require('../extrusion.service');

const PREPARATION_ATTRIBUTES = [
  'id', 'folio', 'formula_id', 'to_area_id', 'destination_qr_code_id', 'total_quantity',
  'status', 'notes', 'metadata', 'prepared_at', 'createdAt',
];
const CONTAINER_PREPARATION_ATTRIBUTES = [
  'id', 'folio', 'formula_id', 'to_area_id', 'destination_qr_code_id', 'total_quantity',
  'remaining_quantity_kg', 'status', 'notes', 'metadata', 'prepared_at', 'createdAt',
];
const FORMULA_ATTRIBUTES = ['id', 'name', 'code'];
const TRACEABLE_ATTRIBUTES = ['id', 'qr_code_id', 'item_type', 'reference_folio', 'quantity_initial', 'metadata'];

function preparationFixture() {
  return {
    id: 44,
    folio: 'TF-RUN-16-TEST_ONLY-PREP-1',
    formula_id: 2,
    to_area_id: 1,
    destination_qr_code_id: 901,
    total_quantity: 500,
    remaining_quantity_kg: 500,
    status: 'PREPARADA',
    notes: 'TEST_ONLY synthetic RUN-16 fixture',
    metadata: { fixture_id: 'TF-RUN-16-TEST_ONLY' },
    prepared_at: new Date('2026-12-14T16:00:00.000Z'),
    createdAt: new Date('2026-12-14T16:00:00.000Z'),
  };
}

function containerFixture(qrCode, id) {
  return {
    id,
    qr_code_id: id + 1000,
    item_type: 'PREPARED_MIX',
    reference_folio: 'TF-RUN-16-TEST_ONLY-PREP-1',
    quantity_initial: 250,
    quantity_current: 250,
    metadata: { container_number: id - 10, total_containers: 2, extruder_id: 1 },
    qr_code: { id: id + 1000, qr_code: qrCode },
  };
}

test('prepared mix history projects only runtime-allowlisted preparation, formula and traceability fields', async () => {
  const originals = {
    preparationFindAll: models.ProcessPreparation.findAll,
    formulaFindByPk: models.Formula.findByPk,
    processFormulaFindByPk: models.ProcessFormula.findByPk,
    areaFindByPk: models.Area.findByPk,
    traceableFindAll: models.TraceableItem.findAll,
  };
  const calls = {};
  models.ProcessPreparation.findAll = async (options) => { calls.preparations = options; return [preparationFixture()]; };
  models.Formula.findByPk = async (_id, options) => { calls.formula = options; return { id: 2, name: 'RUN16 TEST_ONLY', code: 'TEST_ONLY_RUN16_TEST' }; };
  models.ProcessFormula.findByPk = async () => { throw new Error('Active formula should resolve before the legacy fallback.'); };
  models.Area.findByPk = async (id) => ({ id, name: 'EXTRUSION' });
  models.TraceableItem.findAll = async (options) => {
    calls.traceables = options;
    return [containerFixture('TF-RUN-16-TEST_ONLY-MIX-1', 11), containerFixture('TF-RUN-16-TEST_ONLY-MIX-2', 12)];
  };

  try {
    const rows = await extrusionService.getPreparedMixHistory({ limit: 500, sort: 'DESC' });
    assert.deepEqual(calls.preparations.attributes, PREPARATION_ATTRIBUTES);
    assert.deepEqual(calls.formula.attributes, FORMULA_ATTRIBUTES);
    assert.deepEqual(calls.traceables.attributes, TRACEABLE_ATTRIBUTES);
    assert.deepEqual(calls.traceables.include[0].attributes, ['qr_code']);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].total_quantity, 500);
    assert.deepEqual(rows[0].containers.map((container) => ({ qr_code: container.qr_code, capacity_kg: container.capacity_kg })), [
      { qr_code: 'TF-RUN-16-TEST_ONLY-MIX-1', capacity_kg: 250 },
      { qr_code: 'TF-RUN-16-TEST_ONLY-MIX-2', capacity_kg: 250 },
    ]);
  } finally {
    models.ProcessPreparation.findAll = originals.preparationFindAll;
    models.Formula.findByPk = originals.formulaFindByPk;
    models.ProcessFormula.findByPk = originals.processFormulaFindByPk;
    models.Area.findByPk = originals.areaFindByPk;
    models.TraceableItem.findAll = originals.traceableFindAll;
  }
});

test('container lookup projects the protected preparation and queue fields used by its response', async () => {
  const originals = {
    qrFindOne: models.QrCode.findOne,
    traceableFindOne: models.TraceableItem.findOne,
    traceableFindAll: models.TraceableItem.findAll,
    preparationFindOne: models.ProcessPreparation.findOne,
    formulaFindByPk: models.Formula.findByPk,
    processFormulaFindByPk: models.ProcessFormula.findByPk,
    queueFindAll: models.ExtruderQueue.findAll,
    eventFindAll: models.TraceabilityEvent.findAll,
  };
  const calls = {};
  models.QrCode.findOne = async (options) => { calls.qr = options; return { id: 1011, qr_code: 'TF-RUN-16-TEST_ONLY-MIX-1' }; };
  models.TraceableItem.findOne = async (options) => {
    calls.traceable = options;
    return { id: 11, qr_code_id: 1011, item_type: 'PREPARED_MIX', reference_folio: 'TF-RUN-16-TEST_ONLY-PREP-1', quantity_initial: 250, quantity_current: 250, metadata: { preparation_id: 44 } };
  };
  models.ProcessPreparation.findOne = async (options) => { calls.preparation = options; return preparationFixture(); };
  models.Formula.findByPk = async (_id, options) => { calls.formula = options; return { id: 2, name: 'RUN16 TEST_ONLY', code: 'TEST_ONLY_RUN16_TEST' }; };
  models.ProcessFormula.findByPk = async () => { throw new Error('Active formula should resolve before the legacy fallback.'); };
  models.TraceableItem.findAll = async (options) => {
    calls.containers = options;
    return [containerFixture('TF-RUN-16-TEST_ONLY-MIX-1', 11), containerFixture('TF-RUN-16-TEST_ONLY-MIX-2', 12)];
  };
  models.ExtruderQueue.findAll = async (options) => {
    calls.queues = options;
    return [
      { id: 701, consumption_order_qr_id: 'TF-RUN-16-TEST_ONLY-MIX-1', extruder_id: 1, status: 'EN_ESPERA', created_at: new Date('2026-12-14T16:00:00.000Z') },
      { id: 702, consumption_order_qr_id: 'TF-RUN-16-TEST_ONLY-MIX-2', extruder_id: 1, status: 'EN_ESPERA', created_at: new Date('2026-12-14T16:00:00.000Z') },
    ];
  };
  models.TraceabilityEvent.findAll = async () => [];

  try {
    const result = await extrusionService.getMixContainersByQrOrFolio('TF-RUN-16-TEST_ONLY-MIX-1');
    assert.deepEqual(calls.qr.attributes, ['id', 'qr_code']);
    assert.deepEqual(calls.preparation.attributes, CONTAINER_PREPARATION_ATTRIBUTES);
    assert.deepEqual(calls.formula.attributes, FORMULA_ATTRIBUTES);
    assert.deepEqual(calls.containers.attributes, TRACEABLE_ATTRIBUTES);
    assert.deepEqual(calls.containers.include[0].attributes, ['qr_code']);
    assert.deepEqual(calls.queues.attributes, ['id', 'consumption_order_qr_id', 'extruder_id', 'status', 'created_at']);
    assert.equal(result.total_quantity, 500);
    assert.deepEqual(result.containers.map((container) => ({ queue_id: container.queue_id, capacity_kg: container.capacity_kg })), [
      { queue_id: 701, capacity_kg: 250 },
      { queue_id: 702, capacity_kg: 250 },
    ]);
  } finally {
    models.QrCode.findOne = originals.qrFindOne;
    models.TraceableItem.findOne = originals.traceableFindOne;
    models.TraceableItem.findAll = originals.traceableFindAll;
    models.ProcessPreparation.findOne = originals.preparationFindOne;
    models.Formula.findByPk = originals.formulaFindByPk;
    models.ProcessFormula.findByPk = originals.processFormulaFindByPk;
    models.ExtruderQueue.findAll = originals.queueFindAll;
    models.TraceabilityEvent.findAll = originals.eventFindAll;
  }
});
