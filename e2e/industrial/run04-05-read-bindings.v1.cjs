'use strict';

// Uses the existing authenticated application reader. Never generates labels,
// submits a mix or changes a shift. Missing prerequisites remain blockers.
const { verifyTargetIdentity } = require('./industrial-runs-01-04-05-09-15.executor.v1.cjs');
const { validateIndustrialRunFixtureBlueprint } = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');

function reject(message) { throw new Error(`RUN-04/05 binding refused: ${message}`); }
function data(response) {
  if (response?.status !== 200 || response.body?.success !== true) reject('application read failed');
  return response.body.data;
}
function id(value) { return Number.isInteger(Number(value)) && Number(value) > 0; }

async function readMixBindings({ api, blueprint, targetIdentity, expectedInstanceId, seal, references }) {
  const fixture = validateIndustrialRunFixtureBlueprint(blueprint);
  if (!['RUN-04', 'RUN-05'].includes(fixture.runId)) reject('run outside scope');
  verifyTargetIdentity(targetIdentity, expectedInstanceId);
  if (seal?.instanceId !== expectedInstanceId || seal.guardCount !== 60 || seal.fingerprintVerified !== true ||
      seal.operationalSealVerified !== true || seal.namespace !== fixture.namespace || seal.namespaceUnused !== true) reject('verified operational seal required');
  if (typeof api?.get !== 'function' || !id(references?.formulaId) || !id(references?.extruderId)) reject('authenticated reader and exact references required');
  const codes = references.containerQrCodes;
  if (!Array.isArray(codes) || codes.length !== fixture.containerCount || new Set(codes.map((q) => String(q).toUpperCase())).size !== codes.length ||
      codes.some((q) => typeof q !== 'string' || !q.trim())) reject('distinct generated container QR references required');
  const formula = data(await api.get(`/api/extrusion/formulas/${Number(references.formulaId)}`));
  const shift = data(await api.get('/api/extrusion/shifts/session/active'));
  const machines = data(await api.get('/api/extrusion/machines'));
  const machine = (Array.isArray(machines) ? machines : []).find((row) => Number(row.id) === Number(references.extruderId));
  if (Number(formula?.id) !== Number(references.formulaId) || formula.is_active !== true || formula.all_materials_available !== true ||
      !id(shift?.id) || String(shift.status).toUpperCase() !== 'ABIERTO' || shift.is_expired === true ||
      !machine || machine.is_active !== true || machine.status !== 'ACTIVE' ||
      !Array.isArray(machine.compatible_formulas) || !machine.compatible_formulas.some((row) => Number(row.id) === Number(formula.id))) reject('active eligible formula, authorized machine and open shift required');
  if (!Array.isArray(references.inputs) || !references.inputs.length) reject('FIFO inputs required');
  if (new Set(references.inputs.map((row) => String(row.qrCode).toUpperCase())).size !== references.inputs.length) reject('duplicate FIFO input');
  async function assertScopedBatch(batchId) {
    if (!id(batchId)) reject('QR batch identity required');
    const batch = data(await api.get(`/api/qr/batches/${Number(batchId)}`));
    if (Number(batch?.id) !== Number(batchId) || !String(batch.notes || '').includes(`TEST_ONLY ${fixture.namespace}`)) reject('QR batch must carry exact run-scoped TEST_ONLY notes');
  }
  for (const input of references.inputs) {
    const item = (formula.items || []).find((row) => (row.allowed_material_ids || [row.material_id]).map(Number).includes(Number(input.materialId)));
    const fifo = item?.fifo_qrs?.find((row) => String(row.qr_code).toUpperCase() === String(input.qrCode).toUpperCase());
    if (!id(input.materialId) || !fifo || !Number.isFinite(Number(fifo.amount)) || !Number.isFinite(Number(input.quantity)) || Number(input.quantity) <= 0 || Number(input.quantity) > Number(fifo.amount)) reject('input not eligible in backend FIFO readback');
    const lookup = data(await api.get(`/api/qr/lookup/${encodeURIComponent(input.qrCode)}`));
    if (!id(lookup?.qr?.id) || String(lookup.qr.qr_code).toUpperCase() !== String(input.qrCode).toUpperCase()) reject('input QR identity required');
    await assertScopedBatch(lookup.qr.batch_id);
  }
  for (const code of codes) {
    const lookup = data(await api.get(`/api/qr/lookup/${encodeURIComponent(code)}`));
    const qr = lookup?.qr || lookup?.qr_code || lookup;
    if (!id(qr?.id) || !id(qr.batch_id) || String(qr.qr_code).toUpperCase() !== code.toUpperCase() || qr.is_active !== true ||
        !['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(String(qr.status).toUpperCase()) ||
        (Array.isArray(lookup?.events) && lookup.events.some((event) => !['GENERATED', 'CREATED', 'PRINTED'].includes(String(event.event_type).toUpperCase())))) reject('QR must be virgin and bound to this run');
    await assertScopedBatch(qr.batch_id);
  }
  return Object.freeze({ namespace: fixture.namespace, formulaId: Number(formula.id), shiftId: Number(shift.id),
    extruderId: Number(references.extruderId), containerQrCodes: Object.freeze([...codes]),
    inputs: Object.freeze(references.inputs.map((row) => Object.freeze({ ...row }))),
    source: 'APPLICATION_READBACK', status: 'READY_FOR_UI_PREFLIGHT', writes: false });
}

module.exports = { readMixBindings };
