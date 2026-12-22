'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readMixBindings } = require('./run04-05-read-bindings.v1.cjs');
const { createIndustrialRunFixtureBlueprint } = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');

function fixture(runId = 'RUN-04') {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId, executionKey: '12345678-1234-4234-8234-123456789abc' });
  const expectedInstanceId = '87654321-1234-4234-8234-123456789abc';
  const targetIdentity = { verified: true, profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app', owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1', instanceId: expectedInstanceId };
  const seal = { instanceId: expectedInstanceId, guardCount: 60, fingerprintVerified: true, operationalSealVerified: true,
    namespace: blueprint.namespace, namespaceUnused: true };
  const references = { formulaId: 1, extruderId: 2, containerQrCodes: Array.from({ length: blueprint.containerCount }, (_, i) => `QR-${i + 1}`),
    inputs: [{ qrCode: 'MAT-1', materialId: 3, quantity: 5 }] };
  const responses = {
    '/api/extrusion/formulas/1': { id: 1, is_active: true, all_materials_available: true,
      items: [{ allowed_material_ids: [3], fifo_qrs: [{ qr_code: 'MAT-1', amount: 10 }] }] },
    '/api/extrusion/shifts/session/active': { id: 4, status: 'ABIERTO', is_expired: false },
    '/api/extrusion/machines': [{ id: 2, status: 'ACTIVE', is_active: true, compatible_formulas: [{ id: 1 }] }],
    '/api/qr/batches/8': { id: 8, notes: `TEST_ONLY ${blueprint.namespace}` },
    '/api/qr/lookup/MAT-1': { qr: { id: 9, batch_id: 8, qr_code: 'MAT-1' } },
  };
  for (const code of references.containerQrCodes) responses[`/api/qr/lookup/${code}`] = {
    qr: { id: 7, batch_id: 8, qr_code: code, is_active: true, status: 'UNASSIGNED' }, events: [] };
  const calls = [];
  const api = { async get(path) { calls.push(path); assert.ok(path in responses, path); return { status: 200, body: { success: true, data: responses[path] } }; } };
  return { blueprint, expectedInstanceId, targetIdentity, seal, references, api, calls, responses };
}

for (const runId of ['RUN-04', 'RUN-05']) test(`${runId} reads verified application bindings without writes`, async () => {
  const input = fixture(runId);
  const result = await readMixBindings(input);
  assert.equal(result.status, 'READY_FOR_UI_PREFLIGHT');
  assert.equal(result.writes, false);
  assert.equal(result.containerQrCodes.length, input.blueprint.containerCount);
  assert.ok(input.calls.length >= 5);
});

test('missing seal or mismatched identity prevents all reads', async () => {
  const input = fixture();
  input.seal.guardCount = 59;
  await assert.rejects(readMixBindings(input), /seal required/);
  input.seal.guardCount = 60;
  input.targetIdentity.database = 'other';
  await assert.rejects(readMixBindings(input), /authorized industrial identity/);
  assert.deepEqual(input.calls, []);
});

test('duplicate QR, insufficient FIFO, expired shift and unscoped batch fail closed', async () => {
  const duplicate = fixture('RUN-05');
  duplicate.references.containerQrCodes = ['QR-1', 'QR-1'];
  await assert.rejects(readMixBindings(duplicate), /distinct/);
  const fifo = fixture(); fifo.references.inputs[0].quantity = 11;
  await assert.rejects(readMixBindings(fifo), /FIFO/);
  const shift = fixture(); shift.responses['/api/extrusion/shifts/session/active'].is_expired = true;
  await assert.rejects(readMixBindings(shift), /open shift/);
  const batch = fixture(); batch.responses['/api/qr/batches/8'].notes = 'unscoped';
  await assert.rejects(readMixBindings(batch), /TEST_ONLY/);
});
