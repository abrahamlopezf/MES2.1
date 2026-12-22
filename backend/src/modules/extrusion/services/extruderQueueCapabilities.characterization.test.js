'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('queue view retains both denied action contracts when the shift is unavailable', async (t) => {
  const models = require('../../../database/models');
  const snapshots = require('./queueOutputSnapshot.service');
  const queue = {
    id: 901, extruder_id: 2, status: 'EN_ESPERA', consumption_order_qr_id: 'TEST_ONLY_QUEUE',
    toJSON() { return { id: this.id, status: this.status }; },
  };
  t.mock.method(snapshots, 'fetchQueueOutputSnapshots', async () => new Map());
  t.mock.method(models.ExtruderQueue, 'findAll', async () => [queue]);
  t.mock.method(models.Extruder, 'findAll', async () => [{ id: 2, is_active: true, status: 'ACTIVE' }]);
  t.mock.method(models.QrCode, 'findAll', async () => []);
  t.mock.method(models.TraceabilityEvent, 'findAll', async () => []);
  const service = require('../extrusion.service');
  const [machine] = await service.getExtruderQueues({
    actor: { id: 12, role: { code: 'SUPERVISOR_EXTRUSION' } },
    activeShiftSession: null,
  });
  const [view] = machine.waiting;
  assert.deepEqual(view.allowed_actions, []);
  assert.equal(view.actionContract.verified, false);
  assert.equal(view.actionContract.reason, 'ACTIVE_SHIFT_REQUIRED');
  assert.equal(view.transferActionContract.verified, false);
  assert.equal(view.transferActionContract.reason, 'ACTIVE_SHIFT_REQUIRED');
});

test('active and waiting queues render both capability contracts with an open owned shift', async (t) => {
  const models = require('../../../database/models');
  const snapshots = require('./queueOutputSnapshot.service');
  const makeQueue = (id, status, code) => ({
    id, extruder_id: 2, formula_id: id, status, consumption_order_qr_id: code,
    toJSON() { return { id: this.id, status: this.status }; },
  });
  const queues = [makeQueue(901, 'ACTIVA', 'TEST_ONLY_ACTIVE'), makeQueue(902, 'EN_ESPERA', 'TEST_ONLY_WAIT')];
  t.mock.method(snapshots, 'fetchQueueOutputSnapshots', async () => new Map());
  t.mock.method(models.ExtruderQueue, 'findAll', async () => queues);
  t.mock.method(models.Extruder, 'findAll', async () => [{ id: 2, is_active: true, status: 'ACTIVE' }]);
  t.mock.method(models.QrCode, 'findAll', async () => [{ id: 100, qr_code: 'TEST_ONLY_WAIT' }]);
  t.mock.method(models.TraceableItem, 'findAll', async () => [{ qr_code_id: 100, quantity_current: 250 }]);
  t.mock.method(models.TraceabilityEvent, 'findAll', async () => []);
  t.mock.method(models.TraceabilityEvent, 'findOne', async () => null);
  t.mock.method(models.ExtrusionProductionEntry, 'count', async () => 0);
  const service = require('../extrusion.service');
  const [machine] = await service.getExtruderQueues({
    actor: { id: 12, role: { code: 'SUPERVISOR_EXTRUSION' } },
    activeShiftSession: { id: 8, status: 'ABIERTO', supervisor_id: 12, is_expired: false },
  });
  assert.equal(machine.active.id, 901);
  assert.equal(machine.active.actionContract.reason, 'QUEUE_STATUS_NOT_SWITCHABLE');
  assert.equal(machine.active.transferActionContract.reason, 'QUEUE_STATUS_NOT_TRANSFERABLE');
  assert.equal(machine.waiting[0].id, 902);
  assert.equal(machine.waiting[0].container_remaining_quantity_kg, 250);
  assert.equal(machine.waiting[0].actionContract.reason, 'FORMULA_MACHINE_INCOMPATIBLE');
  assert.equal(machine.waiting[0].transferActionContract.reason, 'NO_COMPATIBLE_ACTIVE_DESTINATION');
  assert.deepEqual(machine.waiting[0].allowed_actions, []);
});
