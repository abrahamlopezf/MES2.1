'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const models = require('../../../database/models');
const extrusionService = require('../extrusion.service');
const { DEFAULT_SHIFT_SCHEDULE, getShiftQueueHandoffMode } = require('./shiftPolicy');

test('shift schedule reads project the fields used by the existing response', async () => {
  const originalFindByPk = models.SystemSetting.findByPk;
  const updatedAt = new Date('2026-12-14T08:00:00.000Z');
  const calls = [];
  const schedule = JSON.stringify(DEFAULT_SHIFT_SCHEDULE);
  models.SystemSetting.findByPk = async (key, options) => {
    calls.push({ key, options });
    if (key === 'extrusion.shift_schedule') return { value: schedule, updatedAt, updated_by: 42 };
    if (key === 'extrusion.shift_schedule_pending') return null;
    throw new Error(`Unexpected settings lookup: ${key}`);
  };

  try {
    const result = await extrusionService.getExtrusionShiftSchedule({ includeNextCode: false });

    assert.deepEqual(calls, [
      {
        key: 'extrusion.shift_schedule',
        options: { attributes: ['key', 'value', 'updated_by', 'updatedAt'] },
      },
      {
        key: 'extrusion.shift_schedule_pending',
        options: { attributes: ['key', 'value'] },
      },
    ]);
    assert.equal(result.configured, true);
    assert.equal(result.updated_at, updatedAt);
    assert.equal(result.updated_by, 42);
    assert.equal(result.pending_schedule, null);
    assert.deepEqual(result.shifts.map(({ code, label, start_time, end_time }) => ({ code, label, start_time, end_time })),
      DEFAULT_SHIFT_SCHEDULE.shifts);
  } finally {
    models.SystemSetting.findByPk = originalFindByPk;
  }
});

test('shift entry reads the pending schedule without requiring UPDATE on read-only settings', async () => {
  const originals = {
    getSchedule: extrusionService.getExtrusionShiftSchedule,
    transaction: models.sequelize.transaction,
    query: models.sequelize.query,
    openSession: models.ExtrusionShiftSession.findOne,
    sessionHistory: models.ExtrusionShiftSession.findAll,
    setting: models.SystemSetting.findByPk,
  };
  const settingCalls = [];
  const sessionLookups = [];
  extrusionService.getExtrusionShiftSchedule = async () => DEFAULT_SHIFT_SCHEDULE;
  models.sequelize.transaction = async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } });
  models.sequelize.query = async () => [[], {}];
  models.ExtrusionShiftSession.findOne = async (options) => { sessionLookups.push(options); return null; };
  models.ExtrusionShiftSession.findAll = async () => [];
  models.SystemSetting.findByPk = async (key, options) => {
    settingCalls.push({ key, options });
    return null;
  };

  try {
    const result = await extrusionService.getExtrusionShiftEntryState({
      user: { id: 11, role: { code: 'SUPERVISOR_EXTRUSION' } },
      now: new Date('2026-12-18T16:00:00.000Z'), // Friday, outside the configured operating days.
    });

    assert.equal(result.session, null);
    assert.equal(result.auto_started, false);
    assert.equal(sessionLookups.length, 1);
    assert.ok(sessionLookups[0].transaction);
    assert.equal(sessionLookups[0].lock, undefined);
    assert.equal(settingCalls.length, 1);
    assert.equal(settingCalls[0].key, 'extrusion.shift_schedule_pending');
    assert.deepEqual(settingCalls[0].options.attributes, ['key', 'value']);
    assert.ok(settingCalls[0].options.transaction);
    assert.equal(settingCalls[0].options.lock, undefined);
  } finally {
    extrusionService.getExtrusionShiftSchedule = originals.getSchedule;
    models.sequelize.transaction = originals.transaction;
    models.sequelize.query = originals.query;
    models.ExtrusionShiftSession.findOne = originals.openSession;
    models.ExtrusionShiftSession.findAll = originals.sessionHistory;
    models.SystemSetting.findByPk = originals.setting;
  }
});

test('handoff-ready entry reads the pending schedule without a settings row lock', async () => {
  const originals = {
    schedule: extrusionService.getExtrusionShiftSchedule,
    summary: extrusionService.getExtrusionShiftSessionSummary,
    transaction: models.sequelize.transaction,
    query: models.sequelize.query,
    session: models.ExtrusionShiftSession.findOne,
    setting: models.SystemSetting.findByPk,
    user: models.User.findByPk,
  };
  const calls = [];
  const session = { id: 12, shift_date: '2026-12-14', shift_code: 'TURNO_1',
    supervisor_id: 11, handoff_ready_at: new Date('2026-12-14T23:00:00Z'),
    opened_at: new Date('2026-12-14T12:00:00Z'),
    toJSON() { return { id: this.id, shift_date: this.shift_date, shift_code: this.shift_code }; } };
  extrusionService.getExtrusionShiftSchedule = async () => DEFAULT_SHIFT_SCHEDULE;
  extrusionService.getExtrusionShiftSessionSummary = async () => ({});
  models.sequelize.transaction = async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } });
  models.sequelize.query = async () => [[], {}];
  models.ExtrusionShiftSession.findOne = async () => session;
  models.SystemSetting.findByPk = async (key, options) => { calls.push({ key, options }); return null; };
  models.User.findByPk = async () => null;
  try {
    const result = await extrusionService.getExtrusionShiftEntryState({
      user: { id: 13, role: { code: 'SUPERVISOR_EXTRUSION' } }, now: new Date('2026-12-15T15:00:00Z'),
    });
    assert.equal(result.session.id, 12);
    assert.equal(result.suggested_shift.can_start, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].key, 'extrusion.shift_schedule_pending');
    assert.deepEqual(calls[0].options.attributes, ['key', 'value']);
    assert.ok(calls[0].options.transaction);
    assert.equal(calls[0].options.lock, undefined);
  } finally {
    extrusionService.getExtrusionShiftSchedule = originals.schedule;
    extrusionService.getExtrusionShiftSessionSummary = originals.summary;
    models.sequelize.transaction = originals.transaction;
    models.sequelize.query = originals.query;
    models.ExtrusionShiftSession.findOne = originals.session;
    models.SystemSetting.findByPk = originals.setting;
    models.User.findByPk = originals.user;
  }
});

test('automatic shift start inserts only the runtime-allowlisted session columns', async () => {
  const originals = {
    getSchedule: extrusionService.getExtrusionShiftSchedule,
    getSummary: extrusionService.getExtrusionShiftSessionSummary,
    transaction: models.sequelize.transaction,
    query: models.sequelize.query,
    openSession: models.ExtrusionShiftSession.findOne,
    sessionHistory: models.ExtrusionShiftSession.findAll,
    createSession: models.ExtrusionShiftSession.create,
    setting: models.SystemSetting.findByPk,
    supervisor: models.User.findByPk,
  };
  const creation = {};
  const now = new Date('2026-12-14T16:00:00.000Z');
  const session = {
    id: 123,
    shift_date: '2026-12-14',
    shift_code: 'TURNO_1',
    supervisor_id: 11,
    status: 'ABIERTO',
    opened_at: now,
    closed_at: null,
    toJSON() { return { id: this.id, shift_date: this.shift_date, shift_code: this.shift_code, supervisor_id: this.supervisor_id, status: this.status, opened_at: this.opened_at, closed_at: this.closed_at }; },
  };
  extrusionService.getExtrusionShiftSchedule = async () => DEFAULT_SHIFT_SCHEDULE;
  extrusionService.getExtrusionShiftSessionSummary = async () => ({});
  models.sequelize.transaction = async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } });
  models.sequelize.query = async () => [[], {}];
  models.ExtrusionShiftSession.findOne = async () => null;
  models.ExtrusionShiftSession.findAll = async () => [];
  models.ExtrusionShiftSession.create = async (values, options) => {
    creation.values = values;
    creation.options = options;
    return session;
  };
  models.SystemSetting.findByPk = async () => null;
  models.User.findByPk = async () => null;

  try {
    const result = await extrusionService.getExtrusionShiftEntryState({
      user: { id: 11, role: { code: 'SUPERVISOR_EXTRUSION' } }, now,
    });

    assert.equal(result.auto_started, true);
    assert.equal(result.session.id, 123);
    assert.deepEqual(creation.values, {
      shift_date: '2026-12-14', shift_code: 'TURNO_1', supervisor_id: 11, opened_at: now, status: 'ABIERTO',
    });
    assert.deepEqual(creation.options.fields,
      ['shift_date', 'shift_code', 'supervisor_id', 'opened_at', 'status', 'createdAt', 'updatedAt']);
    assert.ok(creation.options.transaction);
  } finally {
    extrusionService.getExtrusionShiftSchedule = originals.getSchedule;
    extrusionService.getExtrusionShiftSessionSummary = originals.getSummary;
    models.sequelize.transaction = originals.transaction;
    models.sequelize.query = originals.query;
    models.ExtrusionShiftSession.findOne = originals.openSession;
    models.ExtrusionShiftSession.findAll = originals.sessionHistory;
    models.ExtrusionShiftSession.create = originals.createSession;
    models.SystemSetting.findByPk = originals.setting;
    models.User.findByPk = originals.supervisor;
  }
});

test('shift summary projects operational fields while preserving its response values', async () => {
  const originals = {
    processPreparations: models.ProcessPreparation.findAll,
    queues: models.ExtruderQueue.findAll,
    production: models.ExtrusionProductionEntry.findAll,
    scrap: models.ExtrusionScrapLog.findAll,
    transitions: models.ExtrusionTransition.findAll,
    handoffs: models.ExtrusionShiftMixtureHandoff.findAll,
    closures: models.ExtrusionShiftClosure.findAll,
    rackCount: models.PtiRack.count,
    activity: extrusionService.getExtrusionShiftActivity,
    activeMixes: extrusionService.getExtrusionActiveMixesForShift,
  };
  const calls = {};
  models.ProcessPreparation.findAll = async (options) => {
    calls.preparations = options;
    return [{ id: 31, total_quantity: 250, inputs: [{
      material_id: 4, source_silo_id: 2, source_lote_id: 8, source_qr_code_id: 17,
      unit: 'KG', quantity: 250, material: { code: 'MAT-4', name: 'Resina' },
    }] }];
  };
  models.ExtruderQueue.findAll = async (options) => { calls.queues = options; return [{ id: 41 }]; };
  models.ExtrusionProductionEntry.findAll = async (options) => {
    calls.production = options;
    return [{ pti_product_id: 9, pieces: 5, net_weight_kg: 20, mixture_consumed_kg: 22, ptiProduct: { code: 'PTI-9', name: 'PTI' } }];
  };
  models.ExtrusionScrapLog.findAll = async (options) => {
    calls.scrap = options;
    return [{ category: 'OPERATIVA', estimated_weight_kg: 3, scrap_weight_kg: 2, actual_weight_kg: 2.5 }];
  };
  models.ExtrusionTransition.findAll = async () => [];
  models.ExtrusionShiftMixtureHandoff.findAll = async () => [];
  models.ExtrusionShiftClosure.findAll = async (options) => { calls.closures = options; return [{ extruder_id: 6, mass_balance_snapshot: { total: 30 } }]; };
  models.PtiRack.count = async (options) => { calls.rackCount = options; return 2; };
  extrusionService.getExtrusionShiftActivity = async () => ({ used_extruders: [{ id: 6, has_qualifying_activity: true, name: 'Extrusora 6' }] });
  extrusionService.getExtrusionActiveMixesForShift = async () => [];

  try {
    const result = await extrusionService.getExtrusionShiftSessionSummary({
      id: 12, opened_at: new Date('2026-12-14T06:00:00.000Z'),
      closed_at: null, shift_date: '2026-12-14', shift_code: 'TURNO_1',
    });

    assert.deepEqual(calls.preparations.attributes, ['id', 'shift_session_id', 'total_quantity']);
    assert.deepEqual(calls.preparations.include[0].attributes,
      ['id', 'preparation_id', 'material_id', 'source_silo_id', 'source_lote_id', 'source_qr_code_id', 'quantity', 'unit']);
    assert.deepEqual(calls.queues.attributes, ['id']);
    assert.deepEqual(calls.production.attributes,
      ['id', 'shift_session_id', 'voided_at', 'pti_product_id', 'pieces', 'net_weight_kg', 'mixture_consumed_kg']);
    assert.deepEqual(calls.scrap.attributes,
      ['id', 'shift_session_id', 'category', 'estimated_weight_kg', 'scrap_weight_kg', 'actual_weight_kg']);
    assert.deepEqual(calls.closures.attributes, ['extruder_id', 'shift_date', 'shift_code', 'status', 'mass_balance_snapshot']);
    assert.deepEqual(calls.rackCount, { col: 'custody_shift_session_id', where: { custody_shift_session_id: 12 } });
    assert.equal(result.prepared_mixes, 1);
    assert.equal(result.prepared_mix_kg, 250);
    assert.equal(result.queued_mixes, 1);
    assert.equal(result.production_entries, 1);
    assert.equal(result.mixture_consumed_kg, 22);
    assert.equal(result.scrap_records, 1);
    assert.equal(result.estimated_scrap_kg, 3);
    assert.equal(result.weighed_scrap_kg, 2.5);
    assert.equal(result.mass_balance_by_extruder[0].total, 30);
    assert.equal(result.racks_in_custody, 2);
  } finally {
    models.ProcessPreparation.findAll = originals.processPreparations;
    models.ExtruderQueue.findAll = originals.queues;
    models.ExtrusionProductionEntry.findAll = originals.production;
    models.ExtrusionScrapLog.findAll = originals.scrap;
    models.ExtrusionTransition.findAll = originals.transitions;
    models.ExtrusionShiftMixtureHandoff.findAll = originals.handoffs;
    models.ExtrusionShiftClosure.findAll = originals.closures;
    models.PtiRack.count = originals.rackCount;
    extrusionService.getExtrusionShiftActivity = originals.activity;
    extrusionService.getExtrusionActiveMixesForShift = originals.activeMixes;
  }
});

test('active mixture lookup projects queue and preparation fields without changing its result', async () => {
  const originals = {
    queueFindAll: models.ExtruderQueue.findAll,
    preparationFindByPk: models.ProcessPreparation.findByPk,
    extruderFindByPk: models.Extruder.findByPk,
    formulaFindByPk: models.Formula.findByPk,
    traceableLookup: extrusionService.getPreparedMixTraceableItem,
  };
  let queueOptions;
  let preparationOptions;
  models.ExtruderQueue.findAll = async (options) => {
    queueOptions = options;
    return [{ id: 11, extruder_id: 6, formula_id: 5, status: 'ACTIVA', process_preparation_id: 31,
      consumption_order_qr_id: 'MIX-31', output_pti_color: 'Azul' }];
  };
  models.ProcessPreparation.findByPk = async (_id, options) => {
    preparationOptions = options;
    return { total_quantity: 250, remaining_quantity_kg: 200 };
  };
  models.Extruder.findByPk = async () => ({ id: 6, name: 'Extrusora 6', code: 'EXT-6' });
  models.Formula.findByPk = async () => ({ id: 5, code: 'F-5', name: 'Fórmula 5' });
  extrusionService.getPreparedMixTraceableItem = async () => ({ quantity_initial: 250, quantity_current: 200 });

  try {
    const result = await extrusionService.getExtrusionActiveMixesForShift({ id: 12 });

    assert.deepEqual(queueOptions.attributes,
      ['id', 'extruder_id', 'formula_id', 'status', 'process_preparation_id', 'consumption_order_qr_id', 'output_pti_color']);
    assert.deepEqual(preparationOptions.attributes, ['id', 'total_quantity', 'remaining_quantity_kg']);
    assert.deepEqual(result, [{ queue_id: 11, extruder_id: 6, extruder_name: 'Extrusora 6', mixture_qr: 'MIX-31',
      formula_id: 5, formula_code: 'F-5', formula_name: 'Fórmula 5', color: 'Azul', queue_status: 'ACTIVA',
      handoff_mode: getShiftQueueHandoffMode('ACTIVA'), process_preparation_id: 31, expected_remaining_kg: 200, max_transferable_kg: 250 }]);
  } finally {
    models.ExtruderQueue.findAll = originals.queueFindAll;
    models.ProcessPreparation.findByPk = originals.preparationFindByPk;
    models.Extruder.findByPk = originals.extruderFindByPk;
    models.Formula.findByPk = originals.formulaFindByPk;
    extrusionService.getPreparedMixTraceableItem = originals.traceableLookup;
  }
});
