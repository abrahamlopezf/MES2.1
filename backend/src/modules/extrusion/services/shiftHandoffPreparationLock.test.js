'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

for (const tracked of [true, false]) {
  test(`handoff ${tracked ? 'uses locked traceable balance' : 'locks legacy preparation fallback'}`, async (t) => {
    const models = require('../../../database/models');
    const policy = require('./shiftPolicy');
    const service = require('../extrusion.service');
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const reached = new Error('STOP_BEFORE_PERSISTENCE');
    const existing = { id: 1, status: 'ABIERTO', supervisor_id: 1, handoff_ready_at: new Date(),
      save: async () => { throw reached; } };
    const queue = { id: 1, status: 'EN_ESPERA', process_preparation_id: 42, consumption_order_qr_id: 'TEST_ONLY_MIX' };
    t.mock.method(service, 'getExtrusionShiftSchedule', async () => policy.DEFAULT_SHIFT_SCHEDULE);
    t.mock.method(policy, 'getShiftHandoffSuggestion', () => ({ shift_date: '2000-01-03', shift_code: 'TURNO_1' }));
    t.mock.method(models.sequelize, 'transaction', async (callback) => callback(transaction));
    t.mock.method(models.sequelize, 'query', async () => []);
    t.mock.method(models.ExtrusionShiftSession, 'findOne', async ({ where }) => where.status === 'ABIERTO' ? existing : null);
    t.mock.method(models.ExtrusionShiftClosure, 'count', async () => 0);
    t.mock.method(models.SystemSetting, 'findByPk', async () => null);
    t.mock.method(models.ExtruderQueue, 'findAll', async ({ where }) => Array.isArray(where.status) ? [queue] : []);
    t.mock.method(service, 'getPreparedMixTraceableItem', async (qr, tx, lock) => {
      assert.equal(qr, 'TEST_ONLY_MIX');
      assert.equal(tx, transaction);
      assert.equal(lock, true);
      return tracked ? { quantity_current: 250 } : null;
    });
    const preparationRead = t.mock.method(models.ProcessPreparation, 'findByPk', async (id, options) => {
      assert.equal(id, 42);
      assert.equal(options.transaction, transaction);
      assert.equal(options.lock, transaction.LOCK.UPDATE);
      return { remaining_quantity_kg: 250 };
    });
    await assert.rejects(service.openExtrusionShiftSession({
      shift_date: '2000-01-03', shift_code: 'TURNO_1', confirm_carryover: true,
      user: { id: 2, role: { code: 'SUPERVISOR_EXTRUSION' } },
    }), (error) => error === reached);
    assert.equal(preparationRead.mock.callCount(), tracked ? 0 : 1);
  });
}
