'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getShiftForInstant } = require('../src/modules/extrusion/services/shiftPolicy');

test('cierre y recepción de relevo conservan colas y saldos digitales sin escaneo ni pesaje (fixtures revertidos)', {
  skip: process.env.RUN_EXTRUSION_SHIFT_HANDOFF_LOCAL !== '1',
  timeout: 60000,
}, async (t) => {
  require('dotenv').config({ quiet: true });
  const models = require('../src/database/models');
  const service = require('../src/modules/extrusion/extrusion.service');
  const { persistQueueOutputSnapshot } = require('../src/modules/extrusion/services/queueOutputSnapshot.service');
  const { sequelize } = models;
  const { verifyDisposableTestTarget } = require('../src/config/dbGuard');
  const originalTransaction = sequelize.transaction;
  const rollbackMarker = new Error('EXTRUSION_SHIFT_HANDOFF_QA_ROLLBACK');
  let transaction;

  await verifyDisposableTestTarget(sequelize);
  sequelize.options.logging = false;

  try {
    await sequelize.authenticate();
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T23:30:00.000Z') });
    transaction = await originalTransaction.call(sequelize);
    sequelize.transaction = async (...args) => {
      const callback = args.find((value) => typeof value === 'function');
      return callback ? callback(transaction) : transaction;
    };

    const openSessionCount = await models.ExtrusionShiftSession.count({ where: { status: 'ABIERTO' }, transaction });
    if (openSessionCount > 0) {
      t.skip('QA desechable ya tiene un turno abierto; la prueba no debe intervenirlo.');
      return;
    }

    const [outgoingSupervisor, incomingSupervisor] = await Promise.all([
      'qa_supervisor_extrusion',
      'qa_supervisor_extrusion_handoff',
    ].map((username) => models.User.findOne({
      where: { username, is_active: true },
      include: [{ model: models.Role, as: 'role', attributes: ['code', 'area_id'], required: true }],
      transaction,
    })));
    const allowedSupervisorRoles = new Set(['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION']);
    assert.ok(
      outgoingSupervisor && incomingSupervisor && Number(outgoingSupervisor.id) !== Number(incomingSupervisor.id) &&
      allowedSupervisorRoles.has(String(outgoingSupervisor.role?.code || '').toUpperCase()) &&
      allowedSupervisorRoles.has(String(incomingSupervisor.role?.code || '').toUpperCase()),
      'El relevo requiere los dos supervisores sintéticos activos provisionados exclusivamente para QA.',
    );

    const batch = await models.QrBatch.findOne({ attributes: ['id'], transaction });
    const extrusionArea = await models.Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'], transaction });
    const machine = await models.Extruder.findOne({ where: { id: 4, is_active: true, status: 'ACTIVE', is_dynamic_member: true }, transaction });
    const formula = await models.Formula.findOne({
      where: { code: 'F-EXT-CUSTOM-TEST_ONLY-EXT_RED', is_active: true },
      attributes: ['id', 'code', 'name'],
      include: [{
        model: models.PtiProduct,
        as: 'ptiProducts',
        where: { code: 'TEST_ONLY_PTI_EXT_RED', is_active: true },
        required: true,
      }],
      transaction,
    });
    assert.ok(batch && extrusionArea && machine && formula, 'Faltan referencias de QA para crear la precondición transaccional del relevo.');
    const activeQueueCount = await models.ExtruderQueue.count({ where: { extruder_id: machine.id, status: ['ACTIVA', 'EN_ESPERA'] }, transaction });
    if (activeQueueCount > 0) {
      t.skip(`La extrusora ${machine.id} ya tiene mezclas en cola; la prueba no debe intervenirlas.`);
      return;
    }

    const schedule = await service.getExtrusionShiftSchedule({ includeNextCode: false });
    const scheduledShift = getShiftForInstant({ now: new Date(), schedule });
    assert.ok(scheduledShift, 'El reloj sintético debe estar dentro del horario autorizado del turno.');
    const existingShift = await models.ExtrusionShiftSession.findOne({
      where: { shift_date: scheduledShift.shift_date, shift_code: scheduledShift.shift_code },
      transaction,
    });
    if (existingShift) {
      t.skip('La fecha sintética ya tiene una sesión registrada; la prueba no debe reutilizarla.');
      return;
    }
    const outgoing = await service.openExtrusionShiftSession({
      shift_date: scheduledShift.shift_date,
      shift_code: scheduledShift.shift_code,
      user: outgoingSupervisor,
    });
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
    const qrCode = await models.QrCode.create({
      serial: Date.now() * 1000 + Math.floor(Math.random() * 1000),
      qr_code: `QA-TEST-ONLY-HANDOFF-${suffix}`,
      batch_id: batch.id,
      purpose: 'PREPARED_MIX',
      assigned_area_id: extrusionArea.id,
      current_area_id: extrusionArea.id,
      status: 'IN_USE',
      created_by: outgoingSupervisor.id,
    }, { transaction });
    await models.TraceableItem.create({
      qr_code_id: qrCode.id,
      item_type: 'PREPARED_MIX',
      product_name: formula.name,
      origin_area_id: extrusionArea.id,
      current_area_id: extrusionArea.id,
      quantity_initial: 40,
      quantity_current: 40,
      unit: 'KG',
      reference_folio: `QA-TEST-ONLY-${suffix}`,
      metadata: { test_only: true, fixture: 'shift-handoff' },
      created_by: outgoingSupervisor.id,
    }, { transaction });
    const queue = await service.enqueueMix({
      extruder_id: machine.id,
      consumption_order_qr_id: qrCode.qr_code,
      formula_id: formula.id,
      shift_session_id: outgoing.id,
      priority: 1,
      notes: 'TEST_ONLY precondición de cola; la prueba revierte la sesión y el QR.',
      transaction,
    });
    const outputPti = formula.ptiProducts[0];
    await persistQueueOutputSnapshot(sequelize, queue.id, outputPti, transaction);
    const activatedQueue = await service.switchQueuePriority({
      extruder_id: machine.id,
      target_queue_id: queue.id,
      shift_code: outgoing.shift_code,
      shift_session_id: outgoing.id,
      userId: outgoingSupervisor.id,
    });
    assert.equal(activatedQueue.active_queue.status, 'ACTIVA', 'El servicio debe activar la mezcla antes de registrar PTI para el relevo.');

    const rackQrValue = `QA-TEST-ONLY-HANDOFF-RACK-${suffix}`;
    await models.QrCode.create({
      serial: Date.now() * 1000 + Math.floor(Math.random() * 1000),
      qr_code: rackQrValue,
      batch_id: batch.id,
      purpose: 'PTI_RACK',
      assigned_area_id: extrusionArea.id,
      status: 'IN_USE',
      created_by: outgoingSupervisor.id,
    }, { transaction });
    const rack = await models.PtiRack.create({
      rack_code: `QA-TEST-ONLY-HANDOFF-RACK-${suffix}`,
      qr_code: rackQrValue,
      current_quantity: 0,
      max_capacity: 10,
      status: 'VACIO',
      unit_weight_kg: 5,
      location_name: 'TEST_ONLY · relevo de Extrusión',
    }, { transaction });
    const production = await service.scanRackPti({
      rack_qr: rack.qr_code,
      extruder_id: machine.id,
      pti_material_id: outputPti.id,
      quantity: 1,
      weight_kg: 5,
      mixture_qr: qrCode.qr_code,
      shift_code: outgoing.shift_code,
      shift_session_id: outgoing.id,
      userId: outgoingSupervisor.id,
    });
    assert.equal(Number(production.rack.current_quantity), 1, 'El servicio debe registrar una pieza PTI antes del relevo.');

    const machineClosure = await service.closeExtrusionShift({
      extruder_id: machine.id,
      shift_date: outgoing.shift_date,
      shift_code: outgoing.shift_code,
      shift_session_id: outgoing.id,
      weighings: [],
      userId: outgoingSupervisor.id,
    });
    assert.equal(machineClosure.status, 'CERRADO', 'La conciliación por extrusora debe pasar por el servicio antes del cierre general.');
    assert.ok(outgoing?.id, 'La sesión sintética debe abrirse mediante el servicio de turnos.');

    const beforeSummary = await service.getExtrusionShiftSessionSummary(outgoing, { transaction });
    const mixes = beforeSummary.active_mixes_to_transfer || [];
    assert.ok(mixes.length > 0, 'El turno debe conservar mezclas activas o en espera para validar el relevo digital.');

    const closeResult = await service.closeExtrusionShiftSession({
      sessionId: outgoing.id,
      user: { id: outgoingSupervisor.id, role: outgoingSupervisor.role },
    });
    assert.equal(closeResult.handoff_ready, true, 'Con mezclas vivas el cierre debe dejar listo el relevo sin detenerlas.');
    assert.equal(closeResult.active_mixes_to_transfer.length, mixes.length);

    t.mock.timers.tick(30 * 60 * 1000);
    const entryState = await service.getExtrusionShiftEntryState({ user: incomingSupervisor });
    assert.ok(entryState.suggested_shift?.shift_date && entryState.suggested_shift?.shift_code, 'El sistema debe sugerir fecha y turno del supervisor entrante.');

    const received = await service.openExtrusionShiftSession({
      shift_date: entryState.suggested_shift.shift_date,
      shift_code: entryState.suggested_shift.shift_code,
      confirm_carryover: true,
      confirm_active_mixture: true,
      user: incomingSupervisor,
    });

    const handoffs = await models.ExtrusionShiftMixtureHandoff.findAll({
      where: { from_shift_session_id: outgoing.id, to_shift_session_id: received.id },
      order: [['id', 'ASC']],
      transaction,
    });
    assert.equal(handoffs.length, mixes.length, 'Debe haber un movimiento de custodia por cada mezcla confirmada.');
    assert.equal(Number(handoffs.reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0).toFixed(3)), Number(mixes.reduce((sum, row) => sum + Number(row.expected_remaining_kg || 0), 0).toFixed(3)), 'Los saldos aceptados deben conservar el total digital.');

    const queueIds = mixes.map((mix) => Number(mix.queue_id));
    const queuesAfter = await models.ExtruderQueue.findAll({ where: { id: queueIds }, transaction });
    assert.equal(queuesAfter.length, mixes.length);
    assert.ok(queuesAfter.every((queue) => Number(queue.shift_session_id) === Number(received.id)), 'Todas las colas deben quedar bajo el turno entrante.');
    assert.ok(queuesAfter.every((queue) => ['ACTIVA', 'EN_ESPERA'].includes(queue.status)), 'El relevo no debe detener ni consumir las mezclas.');

    const incomingSummary = await service.getExtrusionShiftSessionSummary(received, { transaction });
    assert.equal(Number(incomingSummary.mixture_handoff_in_kg.toFixed(3)), Number(handoffs.reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0).toFixed(3)));
    assert.equal(incomingSummary.active_mixes_to_transfer.length, mixes.length);
    assert.equal(received.supervisor_id, incomingSupervisor.id);

    throw rollbackMarker;
  } catch (error) {
    if (error !== rollbackMarker) throw error;
  } finally {
    sequelize.transaction = originalTransaction;
    if (transaction && !transaction.finished) await transaction.rollback();
    await sequelize.close();
  }
});
