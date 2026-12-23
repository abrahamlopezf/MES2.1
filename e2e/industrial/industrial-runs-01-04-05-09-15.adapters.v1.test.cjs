'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  createIndustrialRunFixtureBlueprint,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');
const {
  API_ORIGIN,
  ROUTE_ADAPTERS,
  SCENARIO_EXECUTION_GAPS,
  assertLocalApiOrigin,
  getScenarioAdapterReadiness,
  requireQrAction,
  createDeterministicFixtureReferences,
  buildQrBatchPayload,
  buildZeroCostReceptionPayload,
  buildMixPayload,
  buildSyntheticPtiIngress,
  buildSyntheticPtiOutputMeasurement,
  buildRackCreationPayload,
  buildProcessOrderPayload,
  buildProcessPickupPayload,
  matchesFixtureBinding,
  performApprovedUiStep,
  assertSuccessfulRouteObservation,
} = require('./industrial-runs-01-04-05-09-15.adapters.v1.cjs');
const { TARGET } = require('./industrial-runs-01-04-05-09-15.executor.v1.cjs');

const EXECUTION_KEY = '6F31C3B4-7621-4F72-9975-5CA9DF29E100';
const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';

test('route inventory maps to current API routes without inventing allowed_actions', () => {
  assert.equal(ROUTE_ADAPTERS['RUN-04'].mix.path, '/api/extrusion/mix');
  assert.equal(ROUTE_ADAPTERS['RUN-05'].mix.requestFields.includes('container_qr_codes:container_count'), true);
  assert.equal(ROUTE_ADAPTERS['RUN-09'].scanRack.path, '/api/extrusion/rack/scan');
  assert.equal(ROUTE_ADAPTERS['RUN-15'].pickup.path, '/api/corte/process-pickup-scan');
  assert.equal(ROUTE_ADAPTERS['RUN-15'].pickup.allowedAction, null);
  assert.match(SCENARIO_EXECUTION_GAPS['RUN-09'].missing[0], /no dedicated rack-change/i);
  assert.equal(getScenarioAdapterReadiness('RUN-05').runId, 'RUN-05');
  for (const runId of ['RUN-04', 'RUN-05']) {
    const setup = ROUTE_ADAPTERS[runId];
    assert.equal(setup.setupMaterialQrBatch.method, 'POST');
    assert.equal(setup.setupMaterialQrBatch.path, '/api/qr/batches');
    assert.match(setup.setupMaterialQrBatch.requestFields.join(' '), /area_code:ALMACEN/);
    assert.equal(setup.setupContainerQrBatch.path, '/api/qr/batches');
    assert.match(setup.setupContainerQrBatch.requestFields.join(' '), /area_code:EXTRUSION/);
    assert.equal(setup.setupReceipt.path, '/api/reception');
    assert.equal(setup.setupReceipt.requestFields.includes('quantity:500'), true);
    assert.equal(setup.setupBatchPrintPreview.method, 'POST');
    assert.equal(setup.setupBatchPrintPreview.path, '/api/qr/batches/:id/print-preview');
    assert.equal(setup.setupLotDetailReadback.method, 'GET');
    assert.equal(setup.setupFormulaReadback.path, '/api/extrusion/formulas');
  }
});

test('fixture references are deterministic and bound to the namespaced blueprint', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const refs = createDeterministicFixtureReferences(blueprint);
  assert.equal(refs.receiptFolio, `${blueprint.namespace}-RECEIPT`);
  assert.equal(refs.qrCodesMustComeFrom, 'AUTHORIZED_QR_GENERATOR');
  assert.throws(() => createDeterministicFixtureReferences({ ...blueprint, testOnlyMarker: 'REAL' }), { code: 'FIXTURE_SCOPE_MISMATCH' });
});

test('QR generator payload stays inside the TEST_ONLY namespace and the exact permitted area', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-05', executionKey: EXECUTION_KEY, containerCount: 2 });
  const payload = buildQrBatchPayload({ runId: 'RUN-05', blueprint, quantity: 2, areaCode: 'EXTRUSION' });
  assert.equal(payload.quantity, 2);
  assert.equal(payload.area_code, 'EXTRUSION');
  assert.ok(payload.nomenclature_prefix.length <= 50);
  assert.match(payload.notes, new RegExp(blueprint.namespace));
  assert.throws(() => buildQrBatchPayload({ runId: 'RUN-05', blueprint, quantity: 2, areaCode: 'TELARES' }), { code: 'QR_BATCH_SCOPE_INVALID' });
});

test('RUN-01 receipt is schema-valid, TEST_ONLY-bound, references a generated warehouse QR, and carries zero costs', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-01', executionKey: EXECUTION_KEY });
  const receipt = buildZeroCostReceptionPayload({
    blueprint,
    material: { id: 24, is_active: true },
    location: { id: 7, area_id: 2, is_active: true },
    locationArea: { id: 2, is_active: true, code: 'ALMACEN' },
    unit: { id: 3, is_active: true },
    testOnlyMaterialEvidence: { verified: true, marker: FIXTURE_MARKER, namespace: blueprint.namespace, materialId: 24, source: 'AUTHORIZED_TEST_ONLY_SEEDER' },
    qrBatch: { id: 71, notes: `[TEST_ONLY:${blueprint.namespace}]`, assigned_area: { code: 'ALMACEN' } },
    qrCodeReadback: [{ qr_code: 'TFQA-RUN01-0001', batch_id: 71, status: 'UNASSIGNED', is_active: true, assigned_area: { code: 'ALMACEN' } }],
    qrCode: 'TFQA-RUN01-0001', quantity: 50, presentationQuantity: 25, presentationUnit: 'kg',
    folio: `${blueprint.namespace}-RECEIPT`,
  });
  assert.equal(receipt.unit_cost, 0);
  assert.equal(receipt.total_cost, 0);
  assert.match(receipt.notes, /TEST_ONLY/);
  assert.throws(() => buildZeroCostReceptionPayload({
    blueprint, material: { id: 24 }, location: { id: 7, area_id: 2 }, locationArea: { id: 2, code: 'ALMACEN' }, unit: { id: 3 },
    testOnlyMaterialEvidence: { verified: true, marker: FIXTURE_MARKER, namespace: blueprint.namespace, materialId: 24, source: 'AUTHORIZED_TEST_ONLY_SEEDER' },
    qrBatch: { id: 71, notes: `[TEST_ONLY:${blueprint.namespace}]`, assigned_area: { code: 'ALMACEN' } },
    qrCodeReadback: [], qrCode: 'unverified', quantity: 50, presentationQuantity: 25,
    presentationUnit: 'kg', folio: `${blueprint.namespace}-RECEIPT`,
  }), { code: 'RECEPTION_FIXTURE_PREFLIGHT_INVALID' });
});

test('mix adapter preserves formula/WIP inputs and accepts only prevalidated unique container QRs', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const payload = buildMixPayload({
    executionNamespace: blueprint.namespace,
    formulaDetails: {
      id: 4, is_active: true, all_materials_available: true,
      items: [{ material_id: 12, allowed_material_ids: [12], fifo_qrs: [{ qr_code: 'CHILD-SN1', amount: 20 }] }],
    },
    uiPayload: { formula_id: 4, container_count: 1, container_qr_codes: ['MIX-QR-01'], inputs: [{ qr_code: 'CHILD-SN1', material_id: 12, quantity: 20 }] },
    validatedContainerQrCodes: [{ qr_code: 'MIX-QR-01', available: true }],
  });
  assert.equal(payload.inputs[0].quantity, 20);
  assert.match(payload.notes, /TEST_ONLY/);
  assert.throws(() => buildMixPayload({
    executionNamespace: blueprint.namespace,
    formulaDetails: { id: 4, is_active: true, all_materials_available: true, items: [] },
    uiPayload: { formula_id: 4, container_count: 1, container_qr_codes: ['MIX-QR-01'], inputs: [] },
    validatedContainerQrCodes: [],
  }), { code: 'MIX_CONTAINER_PREFLIGHT_INVALID' });
});

test('rack ingress carries explicit synthetic provenance and the backend PTI unit standard', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-09', executionKey: EXECUTION_KEY, syntheticMeasurements: [
    { kind: 'input', value: 2.5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
    { kind: 'output', value: 2.5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
  ] });
  const payload = buildSyntheticPtiIngress({
    executionNamespace: blueprint.namespace,
    queue: { consumption_order_qr_id: 'MIX-QR-09', status: 'ACTIVA' },
    pti: { id: 17, net_unit_weight_kg: 2.5 },
    quantity: 1,
    measurement: { kind: 'output', value: 2.5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
    newRackQrCodes: ['RACK-QR-A', 'RACK-QR-B'],
  });
  assert.equal(payload.weight_kg, 2.5);
  assert.equal(payload.unit_weight_kg, 2.5);
  assert.match(payload.notes, /not a physical weighing/i);
  assert.throws(() => buildSyntheticPtiIngress({
    executionNamespace: blueprint.namespace,
    queue: { consumption_order_qr_id: 'MIX-QR-09', status: 'ACTIVA' }, pti: { id: 17, net_unit_weight_kg: 2.5 }, quantity: 1,
    measurement: { value: 2.5, unit: 'kg' },
  }), { code: 'SYNTHETIC_PTI_INGRESS_INVALID' });
});

test('RUN-09 synthetic rack fixtures derive output kg from the active PTI standard and bind rack QR to its batch', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-09', executionKey: EXECUTION_KEY, syntheticMeasurements: [
    { kind: 'input', value: 5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
    { kind: 'output', value: 5, unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
  ] });
  const measurement = buildSyntheticPtiOutputMeasurement({ pti: { id: 17, is_active: true, net_unit_weight_kg: 2.5 }, quantity: 2, executionNamespace: blueprint.namespace });
  assert.equal(measurement.value, 5);
  assert.equal(measurement.physicalMeasurement, false);
  assert.equal(measurement.source, 'ACTIVE_PTI_CATALOG_NET_UNIT_WEIGHT');
  const rack = buildRackCreationPayload({
    blueprint,
    qrCode: 'RACK-QR-01',
    qrBatch: { id: 75, notes: `[TEST_ONLY:${blueprint.namespace}]`, assigned_area: { code: 'EXTRUSION' } },
    qrCodeReadback: [{ qr_code: 'RACK-QR-01', batch_id: 75, status: 'UNASSIGNED', is_active: true, assigned_area: { code: 'EXTRUSION' } }],
    maxCapacity: 1,
  });
  assert.deepEqual(rack, { virgin_qr_code: 'RACK-QR-01', max_capacity: 1 });
  assert.throws(() => buildSyntheticPtiOutputMeasurement({ pti: { id: 17, is_active: true }, quantity: 2, executionNamespace: blueprint.namespace }), { code: 'SYNTHETIC_PTI_MEASUREMENT_SOURCE_INVALID' });
  assert.throws(() => buildRackCreationPayload({ blueprint, qrCode: 'RACK-QR-01', qrBatch: {}, qrCodeReadback: [], maxCapacity: 1 }), { code: 'RACK_FIXTURE_PREFLIGHT_INVALID' });
});

test('custody adapter binds only to a backend-listed roll/spec pair and the QR capability', () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-15', executionKey: EXECUTION_KEY });
  const roll = { id: 3, qr_code: 'ROLL-15', status: 'DISPONIBLE', current_stage: 'TELARES', next_allowed_stage: 'LAMINADO' };
  const options = { id: 8, destination_area_code: 'LAMINADO', eligible_rolls: [roll] };
  const order = buildProcessOrderPayload({ destinationAreaCode: 'LAMINADO', activeSpecification: options, roll, executionNamespace: blueprint.namespace });
  assert.equal(order.requested_roll_count, 1);
  const scan = { success: true, message: { mobile_context: { allowed_actions: [{ key: 'TRANSFER_TO_AREA' }] } } };
  assert.equal(requireQrAction(scan, 'TRANSFER_TO_AREA').source, 'BACKEND_QR_SCAN');
  assert.deepEqual(buildProcessPickupPayload({ roll, destinationAreaCode: 'LAMINADO', traceabilityScan: scan }), { qr_code: 'ROLL-15', destination_area_code: 'LAMINADO' });
  assert.throws(() => buildProcessOrderPayload({ destinationAreaCode: 'GLOBO', activeSpecification: options, roll, executionNamespace: blueprint.namespace }), { code: 'CUSTODY_ROUTE_PREFLIGHT_INVALID' });
  assert.throws(() => buildProcessPickupPayload({ roll, destinationAreaCode: 'LAMINADO', traceabilityScan: { message: { mobile_context: { allowed_actions: [] } } } }), { code: 'QR_ACTION_NOT_ALLOWED' });
});

test('API adapter rejects non-loopback destinations and unverified route responses', () => {
  assert.equal(assertLocalApiOrigin(API_ORIGIN), API_ORIGIN);
  assert.throws(() => assertLocalApiOrigin('https://example.invalid'), { code: 'API_ORIGIN_OUT_OF_SCOPE' });
  assert.equal(assertSuccessfulRouteObservation({ origin: API_ORIGIN, path: '/api/extrusion/mix', method: 'POST', status: 201 }), true);
  assert.throws(() => assertSuccessfulRouteObservation({ origin: API_ORIGIN, path: '/api/extrusion/mix', method: 'DELETE', status: 200 }), { code: 'ROUTE_OBSERVATION_INVALID' });
});

test('structured fixture bindings match exact scenario fields without substring false positives', () => {
  assert.equal(matchesFixtureBinding('{"specification_id":42}', 'TFQA-ORCH-V1-RUN15-' + EXECUTION_KEY, [{ field: 'specification_id', value: 42 }]), true);
  assert.equal(matchesFixtureBinding('{"specification_id":142}', 'TFQA-ORCH-V1-RUN15-' + EXECUTION_KEY, [{ field: 'specification_id', value: 42 }]), false);
});

test('Playwright adapter reports only the actual approved UI request and never returns credentials', async () => {
  const blueprint = createIndustrialRunFixtureBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_KEY });
  const listeners = new Set();
  let responsePredicate;
  let resolveResponse;
  const page = {
    url: () => 'http://127.0.0.1:5174/production/extrusion',
    on: (name, listener) => { if (name === 'request') listeners.add(listener); },
    off: (name, listener) => { if (name === 'request') listeners.delete(listener); },
    waitForResponse: (predicate) => {
      responsePredicate = predicate;
      return new Promise((resolve) => { resolveResponse = resolve; });
    },
  };
  const result = await performApprovedUiStep({
    page,
    runId: 'RUN-04',
    step: 'prepare_mix',
    fixtureNamespace: blueprint.namespace,
    endpoint: { origin: API_ORIGIN, method: 'POST', path: '/api/extrusion/mix' },
    targetIdentity: { ...TARGET, verified: true, instanceId: INSTANCE_ID },
    expectedInstanceId: INSTANCE_ID,
    action: async () => {
      const request = { url: () => API_ORIGIN + '/api/extrusion/mix', method: () => 'POST', postData: () => JSON.stringify({ notes: `[TEST_ONLY:${blueprint.namespace}]` }) };
      for (const listener of listeners) listener(request);
      const response = { url: () => API_ORIGIN + '/api/extrusion/mix', request: () => request, status: () => 201 };
      if (responsePredicate(response)) resolveResponse(response);
    },
  });
  assert.equal(result.transport, 'APPROVED_UI');
  assert.equal(result.completedThroughUi, true);
  assert.equal(result.httpStatus, 201);
  assert.equal(JSON.stringify(result).includes('password'), false);
});
