'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const models = require('../../../database/models');
const extrusionService = require('../extrusion.service');
const { RUN16_ACL_PLAN } = require('../../../scripts/qa-industrial-admin/apply-admin');

const QUEUE_ATTRIBUTES = ['id', 'consumption_order_qr_id', 'process_preparation_id', 'formula_id'];
const FORMULA_ATTRIBUTES = ['id', 'name', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg'];
const PREPARATION_ATTRIBUTES = [
  'id', 'folio', 'total_quantity', 'remaining_quantity_kg', 'formula_snapshot',
  'transformed_cost_per_kg', 'transformed_value_snapshot', 'cost_valuation_status',
];
const CONTAINER_ATTRIBUTES = ['id', 'qr_code_id', 'item_type', 'quantity_initial', 'quantity_current'];
const PRODUCTION_ATTRIBUTES = [
  'id', 'queue_id', 'process_preparation_id', 'mixture_qr', 'pieces', 'net_weight_kg',
  'production_value', 'pti_color_snapshot', 'rack_id', 'recorded_at', 'voided_at',
];
const SCRAP_ATTRIBUTES = [
  'id', 'from_mixture_qr_id', 'to_mixture_qr_id', 'category', 'estimated_weight_kg',
  'actual_weight_kg', 'scrap_weight_kg', 'valuation_total_cost', 'color', 'reason',
  'actual_weight_method', 'created_at',
];

test('mass balance reads exact QA runtime columns and reconciles one 250 kg TEST_ONLY container', async () => {
  const originals = {
    queueFindOne: models.ExtruderQueue.findOne,
    queueFindAll: models.ExtruderQueue.findAll,
    preparationFindByPk: models.ProcessPreparation.findByPk,
    preparationFindOne: models.ProcessPreparation.findOne,
    qrFindOne: models.QrCode.findOne,
    traceableFindOne: models.TraceableItem.findOne,
    productionFindAll: models.ExtrusionProductionEntry.findAll,
    scrapFindAll: models.ExtrusionScrapLog.findAll,
  };
  const calls = {};
  const qr = 'TF-RUN-16-TEST_ONLY-MIX-1';
  models.ExtruderQueue.findOne = async (options) => {
    calls.baseQueue = options;
    return {
      id: 701,
      consumption_order_qr_id: qr,
      process_preparation_id: 44,
      formula_id: 2,
      formula: { id: 2, name: 'RUN-16 TEST_ONLY', batch_size_kg: 500, expected_yield_pieces: 1000, expected_yield_kg: 490 },
    };
  };
  models.ProcessPreparation.findByPk = async (_id, options) => {
    calls.preparation = options;
    return {
      id: 44,
      folio: 'TF-RUN-16-TEST_ONLY-PREP',
      total_quantity: 500,
      remaining_quantity_kg: 500,
      formula_snapshot: { name: 'RUN-16 TEST_ONLY', output_color: 'Amarillo huevo', color_masterbatch_materials: [] },
      transformed_cost_per_kg: null,
      transformed_value_snapshot: null,
      cost_valuation_status: 'PENDIENTE',
    };
  };
  models.QrCode.findOne = async (options) => { calls.qr = options; return { id: 901 }; };
  models.TraceableItem.findOne = async (options) => {
    calls.container = options;
    return { id: 11, qr_code_id: 901, item_type: 'PREPARED_MIX', quantity_initial: 250, quantity_current: 250 };
  };
  models.ExtruderQueue.findAll = async (options) => { calls.relatedQueues = options; return [{ consumption_order_qr_id: qr }]; };
  models.ExtrusionProductionEntry.findAll = async (options) => { calls.production = options; return []; };
  models.ExtrusionScrapLog.findAll = async (options) => { calls.scrap = options; return []; };

  try {
    const result = await extrusionService.getMassBalance(qr);
    assert.deepEqual(calls.baseQueue.attributes, QUEUE_ATTRIBUTES);
    assert.deepEqual(calls.baseQueue.include[0].attributes, FORMULA_ATTRIBUTES);
    assert.deepEqual(calls.preparation.attributes, PREPARATION_ATTRIBUTES);
    assert.deepEqual(calls.qr.attributes, ['id']);
    assert.deepEqual(calls.container.attributes, CONTAINER_ATTRIBUTES);
    assert.deepEqual(calls.relatedQueues.attributes, ['consumption_order_qr_id']);
    assert.deepEqual(calls.production.attributes, PRODUCTION_ATTRIBUTES);
    assert.deepEqual(calls.scrap.attributes, SCRAP_ATTRIBUTES);
    for (const [table, fields] of [
      ['extruder_queues', QUEUE_ATTRIBUTES],
      ['process_preparations', PREPARATION_ATTRIBUTES],
      ['extrusion_production_entries', PRODUCTION_ATTRIBUTES],
      ['extrusion_scrap_logs', SCRAP_ATTRIBUTES],
    ]) {
      const allowed = new Set(RUN16_ACL_PLAN.selectColumns[table]);
      assert.ok(fields.every((field) => allowed.has(field)), `${table} mass-balance projection is outside RUN-16 ACL.`);
    }
    assert.equal(result.preparation_id, 44);
    assert.equal(result.batch_size_kg, 250);
    assert.equal(result.good_output_kg, 0);
    assert.equal(result.actual_scrap_kg, 0);
    assert.equal(result.remaining_mixture_kg, 250);
    assert.equal(result.unexplained_variance_kg, 0);
    assert.equal(result.scrap_records_count, 0);
  } finally {
    models.ExtruderQueue.findOne = originals.queueFindOne;
    models.ExtruderQueue.findAll = originals.queueFindAll;
    models.ProcessPreparation.findByPk = originals.preparationFindByPk;
    models.ProcessPreparation.findOne = originals.preparationFindOne;
    models.QrCode.findOne = originals.qrFindOne;
    models.TraceableItem.findOne = originals.traceableFindOne;
    models.ExtrusionProductionEntry.findAll = originals.productionFindAll;
    models.ExtrusionScrapLog.findAll = originals.scrapFindAll;
  }
});
