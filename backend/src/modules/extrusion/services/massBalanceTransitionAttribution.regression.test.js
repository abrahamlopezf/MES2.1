'use strict';

// Offline characterization of the GET projection. No database connection is opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');

const queues = { A: { id: 1, consumption_order_qr_id: 'A', process_preparation_id: 11 }, B: { id: 2, consumption_order_qr_id: 'B', process_preparation_id: 12 } };
const logs = [
  { id: 1, from_mixture_qr_id: 'A', to_mixture_qr_id: null, category: 'OPERATIVA', estimated_weight_kg: 10, actual_weight_kg: null },
  { id: 2, from_mixture_qr_id: 'A', to_mixture_qr_id: 'B', category: 'MEZCLA_NUEVA', estimated_weight_kg: 12.5, actual_weight_kg: null },
];
const models = {
  sequelize: { Sequelize: { Op } },
  ExtruderQueue: {
    findOne: async ({ where }) => queues[where.consumption_order_qr_id],
    findAll: async ({ where }) => [{ consumption_order_qr_id: where.process_preparation_id === 11 ? 'A' : 'B' }],
  },
  ProcessPreparation: { findByPk: async id => ({ id, total_quantity: 250, remaining_quantity_kg: id === 11 ? 60 : 237.5 }) },
  QrCode: { findOne: async ({ where }) => ({ id: where.qr_code === 'A' ? 1 : 2 }) },
  TraceableItem: { findOne: async ({ where }) => ({ quantity_initial: 250, quantity_current: where.qr_code_id === 1 ? 60 : 237.5 }) },
  ExtrusionProductionEntry: { findAll: async ({ where }) => where.queue_id === 1 ? [{ pieces: 200, net_weight_kg: 180 }] : [] },
  ExtrusionScrapLog: { findAll: async ({ where }) => {
    const qr = where[Op.or][0].from_mixture_qr_id[Op.in][0];
    return logs.filter(log => log.from_mixture_qr_id === qr || log.to_mixture_qr_id === qr);
  } },
};

// Replace the model module only in this isolated test process.
const modelPath = require.resolve('../../../database/models');
require.cache[modelPath] = { id: modelPath, filename: modelPath, loaded: true, exports: models };
const service = require('../extrusion.service');

test('characterizes the retained source projection for an incoming transition', async () => {
  const source = await service.getMassBalance('A');
  const target = await service.getMassBalance('B');
  assert.equal(source.good_output_kg, 180);
  assert.equal(source.total_scrap_kg, 22.5);
  assert.equal(source.remaining_mixture_kg, 60);
  assert.equal(source.unexplained_variance_kg, -12.5);
  assert.equal(target.total_scrap_kg, 12.5);
  assert.equal(target.remaining_mixture_kg, 237.5);
  assert.equal(target.unexplained_variance_kg, 0);
});

test.todo('certify source attribution after an approved change to the mass projection');
