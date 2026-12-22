'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSyntheticFixtureInput,
  buildFixturePlan,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');
const {
  API_ORIGIN,
  UI_ORIGIN,
  buildOperationRequest,
  discoverFixtureBinding,
  assertAllowedActionIfExposed,
  createPlaywrightApiClient,
  createVisibleUiDriver,
  createUiWriteObserver,
  runFirstVisibleUiOperationWithDroppedResponse,
  assertIdempotentReplay,
  assertRun20Before,
  assertRun20After,
  executeIndustrialScenario,
} = require('./industrial-scenario-api-executors.v1.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';

function readyPlan(runId, key) {
  return buildFixturePlan(runId, key, buildSyntheticFixtureInput(runId, key));
}

function bindingFor(runId, key, plan) {
  const common = {
    testOnly: true,
    testOnlyMarker: 'TEST_ONLY',
    fixtureId: plan.fixtureId,
    fixtureNamespace: plan.namespace,
    persisted: true,
    readSource: 'APPLICATION_READBACK',
  };
  if (runId === 'RUN-11') return { ...common, orderUuid: `${key}-uuid`, materialId: 11, lotId: 12, lotQrCode: plan.fixtureValues.partialConsumption.qrRef };
  if (runId === 'RUN-13') return { ...common, extruderId: 2, shiftSessionId: 3, mixtureQrCode: plan.fixtureValues.sourceMix.qrRef };
  if (runId === 'RUN-17') return { ...common, loomId: 4, rackId: 5, bomId: 6, rackQrCode: plan.fixtureValues.inputQr.qrRef };
  if (runId === 'RUN-20') return {
    ...common,
    rollId: 7,
    specificationId: 8,
    laminadoAreaId: 10,
    bomId: 9,
    sourceQrCode: plan.fixtureValues.sourceRoll.qrRef,
    outputQrCodes: plan.fixtureValues.outputs.map((output) => output.qrRef),
  };
  return common;
}

test('generic operation requests use the verified endpoints and exact payloads for supported runs', () => {
  const cases = [
    ['RUN-13', 'EXEC-13', (p) => ({ extruderId: 2, mixtureQrCode: p.fixtureValues.sourceMix.qrRef })],
    ['RUN-17', 'EXEC-17', (p) => ({ loomId: 4, rackId: 5, bomId: 6, rackQrCode: p.fixtureValues.inputQr.qrRef })],
    ['RUN-20', 'EXEC-20', (p) => ({ rollId: 7, specificationId: 8, sourceQrCode: p.fixtureValues.sourceRoll.qrRef,
      outputQrCodes: p.fixtureValues.outputs.map((output) => output.qrRef) })],
  ];
  const expectedPaths = [
    '/api/extrusion/scrap',
    '/api/telares/looms/4/load-creel',
    '/api/laminado/wip/transform-roll',
  ];

  cases.forEach(([runId, key, bindingFactory], index) => {
    const plan = readyPlan(runId, key);
    const binding = { ...bindingFor(runId, key, plan), ...bindingFactory(plan) };
    const request = buildOperationRequest(runId, plan, binding);
    assert.equal(request.path, expectedPaths[index]);
    assert.equal(request.method, 'POST');
    assert.ok(request.payload);
  });

  const run20 = buildOperationRequest('RUN-20', readyPlan('RUN-20', 'EXEC-20'), bindingFor('RUN-20', 'EXEC-20', readyPlan('RUN-20', 'EXEC-20')));
  assert.equal(run20.payload.outputs.length, 2);
  assert.equal(run20.headers, undefined, 'the visible UI generates and sends its own Idempotency-Key');
  assert.equal(Object.hasOwn(run20.payload, 'notes'), false);
  const run17 = buildOperationRequest('RUN-17', readyPlan('RUN-17', 'EXEC-17'), bindingFor('RUN-17', 'EXEC-17', readyPlan('RUN-17', 'EXEC-17')));
  assert.equal(run17.expectedErrorCode, 'PTI_NOT_IN_SELECTED_BOM');
  assert.deepEqual(run17.payload.rack_transfers, [{ rack_id: 5, scanned_qr: 'TEST_ONLY-TF-RUN-17-EXEC-17-RACK-QR', spools_to_load: 1 }]);
});

test('the generic RUN-11 executor rejects the stale 10-to-3 kg contract before any operation request', async () => {
  const plan = readyPlan('RUN-11', 'EXEC-11-GENERIC-BLOCKED');
  const binding = { ...bindingFor('RUN-11', 'EXEC-11-GENERIC-BLOCKED', plan), orderUuid: 'order-11' };
  assert.equal(plan.fixtureValues.partialConsumption.requestedQuantity, 10);
  assert.equal(plan.fixtureValues.partialConsumption.expectedConsumedQuantity, 3);
  assert.throws(() => buildOperationRequest('RUN-11', plan, binding), { code: 'RUN11_DEDICATED_RUNNER_REQUIRED' });

  let apiCalls = 0;
  let preflightCalls = 0;
  let visibleCalls = 0;
  await assert.rejects(() => executeIndustrialScenario({
    runId: 'RUN-11', plan, binding,
    api: { get: async () => { apiCalls += 1; return { status: 200, body: {} }; } },
    page: { url: () => `${UI_ORIGIN}/warehouse` },
    expectedInstanceId: INSTANCE_ID,
    uiOperation: async () => { visibleCalls += 1; },
    preflight: async () => { preflightCalls += 1; },
  }), { code: 'RUN11_DEDICATED_RUNNER_REQUIRED' });
  assert.equal(apiCalls, 0, 'the blocked generic executor must not read API state or issue an operation request');
  assert.equal(preflightCalls, 0, 'the dedicated runner guard must run before the generic preflight');
  assert.equal(visibleCalls, 0, 'the blocked generic executor must not touch visible UI controls');
});

test('an exposed allowed_actions list must authorize the exact operation', () => {
  assert.equal(assertAllowedActionIfExposed({ data: { allowed_actions: [{ endpoint: '/api/laminado/wip/transform-roll' }] } },
    '/api/laminado/wip/transform-roll'), true);
  assert.equal(assertAllowedActionIfExposed({ data: { state: 'READY' } }, '/api/laminado/wip/transform-roll'), false);
  assert.throws(() => assertAllowedActionIfExposed({ allowed_actions: ['cancel'] }, '/api/laminado/wip/transform-roll'), { code: 'ACTION_NOT_ALLOWED' });
});

test('fixture binding discovery reads only namespaced TEST_ONLY records from application APIs', async () => {
  const plan = readyPlan('RUN-11', 'EXEC-DISCOVER');
  const partial = plan.fixtureValues.partialConsumption;
  const api = {
    get: async (path) => {
      if (path === '/api/warehouse/consumption-orders') return { status: 200, body: { data: [{ uuid: 'order-test', notes: plan.namespace }] } };
      if (path === '/api/warehouse/consumption-orders/order-test') return { status: 200, body: { data: {
        uuid: 'order-test', notes: plan.namespace,
        items: [{ material_id: 31, lote_id: 32, requested_quantity: 10, fulfilled_quantity: 0,
          lote: { qr_code: { qr_code: partial.qrRef } } }],
      } } };
      throw new Error(`Unexpected fixture discovery GET ${path}`);
    },
  };
  const binding = await discoverFixtureBinding('RUN-11', plan, api);
  assert.equal(binding.testOnly, true);
  assert.equal(binding.readSource, 'APPLICATION_READBACK');
  assert.equal(binding.fixtureNamespace, plan.namespace);
  assert.equal(binding.orderUuid, 'order-test');
  assert.equal(binding.lotQrCode, partial.qrRef);
});

test('RUN-13 binding discovery uses the active queue, exact synthetic mix QR and open shift', async () => {
  const plan = readyPlan('RUN-13', 'EXEC-DISCOVER-13');
  const api = {
    get: async (path) => {
      if (path === '/api/extrusion/queue') return { status: 200, body: { data: { queues: [
        { id: 41, status: 'ACTIVA', consumption_order_qr_id: plan.fixtureValues.sourceMix.qrRef, extruder_id: 42 },
      ] } } };
      if (path === '/api/extrusion/shifts/session/active') return { status: 200, body: { data: { id: 43 } } };
      throw new Error(`Unexpected fixture discovery GET ${path}`);
    },
  };
  const binding = await discoverFixtureBinding('RUN-13', plan, api);
  assert.equal(binding.extruderId, 42);
  assert.equal(binding.shiftSessionId, 43);
  assert.equal(binding.mixtureQrCode, plan.fixtureValues.sourceMix.qrRef);
});

test('RUN-17 binding discovery resolves exact rack, loom and BOM codes without ID assumptions', async () => {
  const plan = readyPlan('RUN-17', 'EXEC-DISCOVER-17');
  const api = {
    get: async (path) => {
      if (path === '/api/telares/pti-racks') return { status: 200, body: { data: [{ id: 51, rack_code: plan.fixtureValues.access.rackRef }] } };
      if (path === '/api/telares/looms') return { status: 200, body: { data: [{ id: 52, code: plan.fixtureValues.access.loomRef }] } };
      if (path === '/api/telares/boms') return { status: 200, body: { data: [{ id: 53, code: plan.fixtureValues.bom.code }] } };
      throw new Error(`Unexpected fixture discovery GET ${path}`);
    },
  };
  const binding = await discoverFixtureBinding('RUN-17', plan, api);
  assert.equal(binding.rackId, 51);
  assert.equal(binding.loomId, 52);
  assert.equal(binding.bomId, 53);
  assert.equal(binding.rackQrCode, plan.fixtureValues.inputQr.qrRef);
});

test('RUN-20 binding discovery reads the active spec, WIP roll and assigned output QR area', async () => {
  const plan = readyPlan('RUN-20', 'EXEC-DISCOVER-20');
  const fixture = plan.fixtureValues;
  const api = {
    get: async (path) => {
      if (path === '/api/laminado/specifications') return { status: 200, body: { data: [{ id: 61, code: fixture.specification.code }] } };
      if (path === '/api/laminado/wip-summary') return { status: 200, body: { data: { rolls_in_floor: [
        { id: 62, qr_code: fixture.sourceRoll.qrRef, bom_id: 63 },
      ] } } };
      if (path.startsWith('/api/qrcodes/lookup/')) return { status: 200, body: { data: {
        qr: { id: 64, qr_code: path.split('/').pop(), assigned_area_id: 65 }, traceability_tree: [],
      } } };
      throw new Error(`Unexpected fixture discovery GET ${path}`);
    },
  };
  const binding = await discoverFixtureBinding('RUN-20', plan, api);
  assert.equal(binding.rollId, 62);
  assert.equal(binding.specificationId, 61);
  assert.equal(binding.bomId, 63);
  assert.equal(binding.laminadoAreaId, 65);
  assert.deepEqual(binding.outputQrCodes, fixture.outputs.map((output) => output.qrRef));
});

test('RUN-20 requires exact recipe WIP before and persisted zero after the visible idempotent retry', () => {
  const plan = readyPlan('RUN-20', 'EXEC-RUN20-WIP-EVIDENCE');
  const binding = bindingFor('RUN-20', 'EXEC-RUN20-WIP-EVIDENCE', plan);
  const fixture = plan.fixtureValues;
  const materialCode = fixture.recipeWip.materialInternalCode;
  const recipeQr = fixture.recipeWip.qrRef;
  const sourceQr = fixture.sourceRoll.qrRef;
  const outputQrs = fixture.outputs.map((row) => row.qrRef);
  const specification = {
    code: `${plan.namespace}:SPEC-LAM-1N`, is_active: true,
    loom_roll_requirements: { max_outputs_per_input: 2, allowed_bom_ids: [binding.bomId] },
    materials: [{ material_id: 808, quantity: 0.15, unit: 'KG', material: { internal_code: materialCode } }],
  };
  const before = {
    specification,
    wip: { rolls_in_floor: [{ qr_code: sourceQr }], warehouse_materials: [{ id: 901, material_id: 808,
      internal_code: materialCode, qr_code: recipeQr, amount_kg: 0.15 }] },
    recipeWip: { materialId: 808, internalCode: materialCode,
      rows: [{ id: 901, qrCode: recipeQr, amountKg: 0.15 }], totalKg: 0.15 },
    recipeQr: { qr_code: recipeQr, is_active: true, status: 'ASSIGNED' },
    recipeQrTrace: [{ qr_code: recipeQr, status: 'ASSIGNED' }],
    sourceLookup: { operational_routing: { current_stage: 'LAMINADO' } },
    outputQrs: outputQrs.map((qr_code) => ({ qr_code, id: 1001, is_active: true,
      entity_id: null, entity_type: null, assigned_area_id: binding.laminadoAreaId, status: 'ASSIGNED' })),
    outputTraces: [],
  };
  assert.doesNotThrow(() => assertRun20Before(before, plan, binding));

  const after = {
    ...before,
    wip: { rolls_in_floor: [], warehouse_materials: [] },
    recipeWip: { materialId: 808, internalCode: materialCode, rows: [], totalKg: 0 },
    recipeQr: { qr_code: recipeQr, is_active: false, status: 'CONSUMED' },
    recipeQrTrace: [{ qr_code: recipeQr, status: 'CONSUMED' }],
    outputQrs: outputQrs.map((qr_code, index) => ({ qr_code, id: 1101 + index, is_active: true,
      entity_id: 2001 + index, entity_type: 'VIAJERO_ROLL', current_area_id: binding.laminadoAreaId, status: 'ACTIVE' })),
    outputTraces: outputQrs.map((qr_code) => ({ parent_qr: sourceQr, child_qr: qr_code })),
  };
  assert.doesNotThrow(() => assertRun20After(before, after, plan, binding));
  assert.throws(() => assertRun20After(before, { ...after, recipeWip: { ...after.recipeWip, totalKg: 0.15 } }, plan, binding),
    { code: 'RUN20_TRACEABILITY_MISMATCH' });
});

test('read-only API client exposes no POST helper and UI driver exposes only visible locator controls', () => {
  const page = {
    evaluate() {},
    getByRole() { return { click() {}, fill() {}, locator() { return { press() {} }; } }; },
  };
  const api = createPlaywrightApiClient(page);
  assert.equal(typeof api.get, 'function');
  assert.equal(api.post, undefined);
  const ui = createVisibleUiDriver(page);
  assert.equal(ui.evaluate, undefined);
  assert.equal(ui.getByRole('button').click instanceof Function, true);
  assert.equal(ui.getByRole('button').locator('input').press instanceof Function, true);
});

test('RUN-17 stays blocked because the visible Telares UI prevents an incompatible scan from reaching the API', async () => {
  const plan = readyPlan('RUN-17', 'EXEC-READONLY');
  const binding = bindingFor('RUN-17', 'EXEC-READONLY', plan);
  let preflightCalls = 0;
  let apiCalls = 0;
  const api = {
    get: async () => { apiCalls += 1; return { status: 200, body: {} }; },
  };
  await assert.rejects(() => executeIndustrialScenario({
    runId: 'RUN-17', plan, binding, api,
    page: { url: () => `${UI_ORIGIN}/telares` },
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => { preflightCalls += 1; },
    uiOperation: async () => {},
  }), { code: 'UI_GUARD_BLOCKS_NEGATIVE_SCENARIO' });
  assert.equal(preflightCalls, 0);
  assert.equal(apiCalls, 0);
});

test('RUN-13 stays blocked because shift-close MERMA_COLOR is unassigned and excluded from per-mixture balance', async () => {
  const plan = readyPlan('RUN-13', 'EXEC-RUN13-UI-CONTRACT');
  let reads = 0;
  let preflight = 0;
  await assert.rejects(() => executeIndustrialScenario({
    runId: 'RUN-13', plan, binding: bindingFor('RUN-13', 'EXEC-RUN13-UI-CONTRACT', plan),
    api: { get: async () => { reads += 1; return { status: 200, body: {} }; } },
    page: { url: () => `${UI_ORIGIN}/production/extrusion` },
    expectedInstanceId: INSTANCE_ID,
    uiOperation: async () => {},
    preflight: async () => { preflight += 1; },
  }), { code: 'UI_FLOW_CONTRACT_MISMATCH' });
  assert.equal(reads, 0);
  assert.equal(preflight, 0);
});

test('generic RUN-11 is rejected before target lookup until its full authorized criteria are supported', async () => {
  const plan = readyPlan('RUN-11', 'EXEC-PREFLIGHT');
  const binding = bindingFor('RUN-11', 'EXEC-PREFLIGHT', plan);
  let apiCalls = 0;
  let preflightCalls = 0;
  let uiCalls = 0;
  await assert.rejects(() => executeIndustrialScenario({
    runId: 'RUN-11', plan, binding,
    api: { get: async () => { apiCalls += 1; return { status: 500, body: null }; } },
    page: { url: () => `${UI_ORIGIN}/warehouse` },
    expectedInstanceId: INSTANCE_ID,
    uiOperation: async () => { uiCalls += 1; },
    preflight: async () => { preflightCalls += 1; throw Object.assign(new Error('preflight failed'), { code: 'PREFLIGHT_FAILED' }); },
  }), { code: 'RUN11_DEDICATED_RUNNER_REQUIRED' });
  assert.equal(apiCalls, 0);
  assert.equal(preflightCalls, 0);
  assert.equal(uiCalls, 0);
});

test('RUN-20 requires the visible retry callback and Playwright response-loss hook before preflight', async () => {
  const runId = 'RUN-20';
  const plan = readyPlan(runId, 'EXEC-IDEMPOTENCY');
  const binding = bindingFor(runId, 'EXEC-IDEMPOTENCY', plan);
  let apiCalls = 0;
  let preflightCalls = 0;
  await assert.rejects(() => executeIndustrialScenario({
    runId, plan, binding,
    api: { get: async () => { apiCalls += 1; return { status: 200, body: {} }; } },
    page: { url: () => `${UI_ORIGIN}/laminado` },
    expectedInstanceId: INSTANCE_ID,
    uiOperation: async () => {},
    uiRetryOperation: async () => {},
    preflight: async () => { preflightCalls += 1; },
  }), { code: 'PLAYWRIGHT_ROUTE_HOOK_REQUIRED' });
  assert.equal(apiCalls, 0);
  assert.equal(preflightCalls, 0);
});

test('RUN-14 has no API executor and is rejected before any target lookup', async () => {
  let preflightCalls = 0;
  await assert.rejects(() => executeIndustrialScenario({
    runId: 'RUN-14',
    page: { url: () => `${UI_ORIGIN}/scrap` },
    api: { get: async () => ({ status: 200, body: {} }) },
    preflight: async () => { preflightCalls += 1; },
    expectedInstanceId: INSTANCE_ID,
  }), { code: 'RUN_EXECUTOR_UNAVAILABLE' });
  assert.equal(preflightCalls, 0);
});

test('executor constants remain pinned to the authorized loopback UI and API', () => {
  assert.equal(UI_ORIGIN, 'http://127.0.0.1:5174');
  assert.equal(API_ORIGIN, 'http://127.0.0.1:4001');
});

test('browser write observer captures only the expected UI-emitted POST', async () => {
  const listeners = new Map();
  const page = {
    on: (event, callback) => listeners.set(event, callback),
    off: (event) => listeners.delete(event),
  };
  const request = {
    url: () => `${API_ORIGIN}/api/test/write`, method: () => 'POST', resourceType: () => 'xhr',
    postData: () => JSON.stringify({ value: 'TEST_ONLY' }),
    headers: () => ({ 'idempotency-key': 'synthetic-key' }),
  };
  const visibleActions = [{ method: 'click' }];
  const observer = createUiWriteObserver(page, { method: 'POST', path: '/api/test/write' }, visibleActions);
  listeners.get('request')(request);
  await listeners.get('response')({
    request: () => request,
    status: () => 200,
    json: async () => ({ ok: true }),
  });
  const [observed] = await observer.finish();
  assert.deepEqual(observed.body, { value: 'TEST_ONLY' });
  assert.equal(observed.status, 200);
  assert.equal(observed.idempotencyKey, 'synthetic-key');
});

test('browser write observer rejects a POST that has no preceding visible locator action', async () => {
  const listeners = new Map();
  const page = { on: (event, callback) => listeners.set(event, callback), off: (event) => listeners.delete(event) };
  const request = {
    url: () => `${API_ORIGIN}/api/test/write`, method: () => 'POST', resourceType: () => 'fetch',
    postData: () => JSON.stringify({ value: 'TEST_ONLY' }), headers: () => ({}),
  };
  const observer = createUiWriteObserver(page, { method: 'POST', path: '/api/test/write' });
  listeners.get('request')(request);
  await assert.rejects(() => observer.finish(), { code: 'UNEXPECTED_UI_WRITE' });
});

test('RUN-20 lost-response hook forwards only a click-originated UI POST and captures backend success', async () => {
  const listeners = new Map();
  let routeHandler;
  let forwarded = 0;
  const postBody = { roll_id: 7, specification_id: 8, outputs: [{ virgin_qr_code: 'TEST_ONLY-QR' }], scrap_meters: 0 };
  const request = {
    url: () => `${API_ORIGIN}/api/laminado/wip/transform-roll`, method: () => 'POST', resourceType: () => 'xhr',
    postData: () => JSON.stringify(postBody), headers: () => ({ 'idempotency-key': 'generated-by-visible-form' }),
    failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
  };
  const page = {
    route: async (_url, handler) => { routeHandler = handler; },
    unroute: async () => { routeHandler = null; },
    on: (event, callback) => listeners.set(event, callback),
    off: (event) => listeners.delete(event),
    getByRole: () => ({ click: async () => {
      assert.equal(typeof routeHandler, 'function');
      listeners.get('request')(request);
      await routeHandler({
        request: () => request,
        fetch: async () => {
          forwarded += 1;
          return { status: () => 200, json: async () => ({ data: { outputs: [{ qr_code: 'TEST_ONLY-QR' }] } }) };
        },
        abort: async () => listeners.get('requestfailed')(request),
        continue: async () => {},
        fulfill: async () => {},
      });
    } }),
  };
  const plan = readyPlan('RUN-20', 'EXEC-UI-RETRY');
  const result = await runFirstVisibleUiOperationWithDroppedResponse({
    page,
    runId: 'RUN-20', plan, binding: bindingFor('RUN-20', 'EXEC-UI-RETRY', plan),
    request: { method: 'POST', path: '/api/laminado/wip/transform-roll', payload: postBody, expectedStatus: 200 },
    uiOperation: async ({ ui }) => { await ui.getByRole('button', { name: 'Confirmar Transformación en LAMINADO y Asignar QR' }).click(); },
  });
  assert.equal(forwarded, 1);
  assert.equal(result.record.failed, true);
  assert.equal(result.record.idempotencyKey, 'generated-by-visible-form');
  assert.equal(result.backendResponse.status, 200);
  assert.deepEqual(result.backendResponse.body.data.outputs, [{ qr_code: 'TEST_ONLY-QR' }]);
  assert.equal(routeHandler, null);
});

test('RUN-20 replay binds the retry to the first dropped response and exact payload', () => {
  const firstRecord = {
    failed: true,
    idempotencyKey: 'test-only-idempotency-key',
    bodyFingerprint: 'payload-hash-1',
  };
  const replay = {
    idempotencyKey: 'test-only-idempotency-key',
    bodyFingerprint: 'payload-hash-1',
    responseBody: { data: { idempotent_replay: true } },
  };
  assert.equal(assertIdempotentReplay({ firstRecord, replay }), true);
  assert.throws(() => assertIdempotentReplay({ firstRecord, replay: { ...replay, bodyFingerprint: 'payload-hash-2' } }), {
    code: 'IDEMPOTENCY_REPLAY_UNVERIFIED',
  });
  assert.throws(() => assertIdempotentReplay({ firstRecord, replay: { ...replay, idempotencyKey: 'different-key' } }), {
    code: 'IDEMPOTENCY_REPLAY_UNVERIFIED',
  });
  assert.throws(() => assertIdempotentReplay({ firstRecord, replay: { ...replay, responseBody: { data: { idempotent_replay: false } } } }), {
    code: 'IDEMPOTENCY_REPLAY_UNVERIFIED',
  });
  assert.throws(() => assertIdempotentReplay({ firstRecord: { ...firstRecord, failed: false }, replay }), {
    code: 'IDEMPOTENCY_REPLAY_UNVERIFIED',
  });
});
