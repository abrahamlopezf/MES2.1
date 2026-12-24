'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const plantSyncService = require('./plantSync.service');

test('plantSync: getAllowedTabsForUser devuelve pestañas según rol sin hardcodeo en frontend', () => {
  assert.deepEqual(
    plantSyncService.getAllowedTabsForUser({ role: { code: 'SUPERADMIN' } }),
    ['pti-rack', 'extruder-run', 'loom-creel', 'viajero-roll'],
  );
  assert.deepEqual(
    plantSyncService.getAllowedTabsForUser({ role: { code: 'ADMIN_EXT' } }),
    ['pti-rack', 'extruder-run'],
  );
  assert.deepEqual(
    plantSyncService.getAllowedTabsForUser({ role: { code: 'SUPERVISOR_TELARES' } }),
    ['pti-rack', 'loom-creel', 'viajero-roll'],
  );
  assert.deepEqual(
    plantSyncService.getAllowedTabsForUser({ role: { code: 'OPERADOR_EXTRUSION' } }),
    [],
  );
});

test('plantSync: rechaza roles no autorizados antes de abrir transacción', async () => {
  const operator = { id: 99, role: { code: 'OPERADOR_TELARES' } };
  await assert.rejects(
    () => plantSyncService.syncExtruderRun({ extruder_id: 1, formula_id: 1, remaining_kg: 50 }, operator),
    (err) => err.statusCode === 403 && err.code === 'FORBIDDEN',
  );
  await assert.rejects(
    () => plantSyncService.syncLoomCreel({ loom_id: 1, pti_product_id: 1, quantity_spools: 10 }, { id: 98, role: { code: 'ADMIN_EXT' } }),
    (err) => err.statusCode === 403 && err.code === 'FORBIDDEN',
  );
});

test('plantSync: valida cantidades y campos obligatorios antes de tocar base de datos', async () => {
  const admin = { id: 1, role: { code: 'SUPERADMIN' } };
  await assert.rejects(
    () => plantSyncService.syncPtiRack({ pti_product_id: 1, quantity_spools: 0 }, admin),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => plantSyncService.syncExtruderRun({ extruder_id: 1, formula_id: 1, remaining_kg: -5 }, admin),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => plantSyncService.syncViajeroRoll({ loom_id: 1, bom_id: 1, meters: 100, current_stage: 'INVALIDA' }, admin),
    (err) => err.statusCode === 400,
  );
});
