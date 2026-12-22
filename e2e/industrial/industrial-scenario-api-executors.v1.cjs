'use strict';

// UI-driven executors for RUN-11/13/17/20. Read-only preflight/readback uses
// the authenticated application API; every write must be caused by an
// explicit visible-control callback and observed as a browser network event.
// No direct POST/fetch, SQL, fixture creation or cleanup is performed here.

const { createHash } = require('node:crypto');
const {
  FORMAT,
  VERSION,
  RUNS,
  buildFixtureIdentity,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');
const {
  assertIndustrialTargetResponse,
  readIndustrialExpectedInstanceId,
} = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');

const UI_ORIGIN = 'http://127.0.0.1:5174';
const API_ORIGIN = 'http://127.0.0.1:4001';
const TEST_ONLY_MARKER = 'TEST_ONLY';
const ROUTES = Object.freeze({
  'RUN-11': Object.freeze({ method: 'POST', path: (binding) => `/api/warehouse/consumption-orders/${encodeURIComponent(binding.orderUuid)}/scan-item`, role: ['WAREHOUSEMAN', 'ADMIN_ALM', 'SUP_ALM'] }),
  'RUN-13': Object.freeze({ method: 'POST', path: () => '/api/extrusion/scrap', role: ['OPERADOR_EXTRUSION'] }),
  'RUN-17': Object.freeze({ method: 'POST', path: (binding) => `/api/telares/looms/${encodeURIComponent(binding.loomId)}/load-creel`, role: ['OPERADOR_TELARES'], expectedStatus: 409 }),
  'RUN-20': Object.freeze({ method: 'POST', path: () => '/api/laminado/wip/transform-roll', role: ['OPERADOR_LAMINADO'] }),
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function apiData(body) {
  let value = body;
  for (let depth = 0; depth < 4 && value && !Array.isArray(value) && value.data !== undefined; depth += 1) value = value.data;
  return value;
}

function apiItems(body) {
  const value = apiData(body);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'data', 'orders', 'queues', 'containers', 'boms', 'looms', 'racks', 'specifications', 'rolls']) {
    if (Array.isArray(value?.[key])) return value[key];
  }
  return [];
}

function walkObjects(value, result = []) {
  if (!value || typeof value !== 'object') return result;
  if (!Array.isArray(value)) result.push(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) walkObjects(child, result);
  return result;
}

function findUnique(rows, predicate, label) {
  const matches = rows.filter(predicate);
  if (matches.length !== 1) fail('FIXTURE_BINDING_AMBIGUOUS', `${label} readback matched ${matches.length} records; exactly one is required.`);
  return matches[0];
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function requireTestOnlyBinding(binding, plan) {
  if (!binding || binding.testOnly !== true || binding.testOnlyMarker !== TEST_ONLY_MARKER ||
      binding.fixtureId !== plan.fixtureId || binding.fixtureNamespace !== plan.namespace ||
      binding.persisted !== true || binding.readSource !== 'APPLICATION_READBACK') {
    fail('FIXTURE_BINDING_UNVERIFIED', 'A persisted TEST_ONLY fixture binding from authenticated application readback is required.');
  }
}

function verifyRole(authBody, expectedRoles) {
  const user = apiData(authBody);
  const role = String(user?.role?.code || user?.role_code || user?.role || '').toUpperCase();
  if (!expectedRoles.includes(role)) fail('ACTOR_ROLE_NOT_AUTHORIZED', `Authenticated actor role ${role || '(missing)'} is not authorized for this endpoint.`);
  return Object.freeze({ userId: Number(user.id), role });
}

function findAllowedActions(value, result = []) {
  if (!value || typeof value !== 'object') return result;
  if (Array.isArray(value.allowed_actions)) result.push(value.allowed_actions);
  if (Array.isArray(value)) for (const child of value) findAllowedActions(child, result);
  else for (const child of Object.values(value)) findAllowedActions(child, result);
  return result;
}

function actionCandidates(action) {
  if (typeof action === 'string') return [action];
  if (!action || typeof action !== 'object') return [];
  return ['path', 'endpoint', 'href', 'route', 'code', 'action', 'key', 'id'].map((key) => action[key]).filter((value) => typeof value === 'string');
}

function assertAllowedActionIfExposed(state, expectedPath, expectedCodes = []) {
  const lists = findAllowedActions(state);
  if (!lists.length) return false;
  const accepted = new Set([expectedPath, ...expectedCodes].map((value) => String(value).trim().toLowerCase()));
  if (!lists.some((actions) => actions.some((action) => actionCandidates(action).some((candidate) => accepted.has(candidate.trim().toLowerCase()))))) {
    fail('ACTION_NOT_ALLOWED', `The backend exposed allowed_actions but none authorizes ${expectedPath}.`);
  }
  return true;
}

function buildOperationRequest(runId, plan, binding) {
  if (runId === 'RUN-11') {
    fail('RUN11_DEDICATED_RUNNER_REQUIRED', 'The generic executor cannot certify RUN-11. Use the reviewed visible RUN-11 v2 runner, which proves the authorized 500 = 250 + 250 flow, follow-up operation, persistence, traceability and exact-once debit.');
  }
  requireTestOnlyBinding(binding, plan);
  const fixture = plan.fixtureValues;
  if (runId === 'RUN-11') {
    if (!binding.orderUuid || !binding.lotQrCode || binding.lotQrCode !== fixture.partialConsumption.qrRef) {
      fail('FIXTURE_BINDING_MISMATCH', 'RUN-11 requires the exact namespaced ODC UUID and TEST_ONLY lot QR.');
    }
    return Object.freeze({ method: 'POST', path: ROUTES[runId].path(binding), payload: { qr_code: binding.lotQrCode }, expectedStatus: 200, expectedActions: ['scan-item', 'scan_item', 'fulfill'] });
  }
  if (runId === 'RUN-13') {
    if (!Number.isInteger(Number(binding.extruderId)) || Number(binding.extruderId) <= 0 ||
        binding.mixtureQrCode !== fixture.sourceMix.qrRef) {
      fail('FIXTURE_BINDING_MISMATCH', 'RUN-13 requires the TEST_ONLY extruder binding and prepared-mix QR.');
    }
    return Object.freeze({
      method: 'POST', path: ROUTES[runId].path(binding),
      payload: { ...fixture.servicePayload, extruder_id: Number(binding.extruderId) },
      expectedStatus: 201, expectedActions: ['scrap', 'scrap.create', 'registerScrap'],
    });
  }
  if (runId === 'RUN-17') {
    if (!Number.isInteger(Number(binding.loomId)) || !Number.isInteger(Number(binding.rackId)) ||
        !Number.isInteger(Number(binding.bomId)) || binding.rackQrCode !== fixture.inputQr.qrRef) {
      fail('FIXTURE_BINDING_MISMATCH', 'RUN-17 requires the TEST_ONLY loom, rack, BOM and rack-QR bindings.');
    }
    return Object.freeze({
      method: 'POST', path: ROUTES[runId].path(binding),
      payload: { rack_transfers: [{ rack_id: Number(binding.rackId), scanned_qr: binding.rackQrCode, spools_to_load: 1 }], bom_id: Number(binding.bomId) },
      expectedStatus: 409, expectedErrorCode: 'PTI_NOT_IN_SELECTED_BOM', expectedActions: ['load-creel', 'load_creel'],
    });
  }
  if (runId === 'RUN-20') {
    if (!Number.isInteger(Number(binding.rollId)) || !Number.isInteger(Number(binding.specificationId)) ||
        !Number.isInteger(Number(binding.laminadoAreaId)) ||
        binding.sourceQrCode !== fixture.sourceRoll.qrRef || !Array.isArray(binding.outputQrCodes) ||
        binding.outputQrCodes.length !== fixture.outputs.length ||
        binding.outputQrCodes.some((qr, index) => qr !== fixture.outputs[index].qrRef)) {
      fail('FIXTURE_BINDING_MISMATCH', 'RUN-20 requires the exact TEST_ONLY roll, specification and distinct output QR bindings.');
    }
    return Object.freeze({
      method: 'POST', path: ROUTES[runId].path(binding),
      payload: {
        roll_id: Number(binding.rollId),
        specification_id: Number(binding.specificationId),
        outputs: fixture.outputs.map((output) => ({
          virgin_qr_code: output.qrRef,
          meters_out: output.metersOut,
          weight_out_kg: output.weightKg,
        })),
        scrap_meters: fixture.scrapMeters,
      },
      expectedStatus: 200,
      expectedActions: ['transform-roll', 'transform_roll', 'transformRoll'],
    });
  }
  fail('RUN_EXECUTOR_UNAVAILABLE', `No API adapter exists for ${runId}; RUN-14 remains blocked by its missing route.`);
}

async function discoverFixtureBinding(runId, plan, api) {
  const common = {
    testOnly: true,
    testOnlyMarker: TEST_ONLY_MARKER,
    fixtureId: plan.fixtureId,
    fixtureNamespace: plan.namespace,
    persisted: true,
    readSource: 'APPLICATION_READBACK',
  };
  const fixture = plan.fixtureValues;

  if (runId === 'RUN-11') {
    const ordersResponse = await get(api, '/api/warehouse/consumption-orders');
    const orderList = apiItems(ordersResponse.body).filter((order) => String(order.notes || '').includes(plan.namespace));
    const listedOrder = findUnique(orderList, () => true, 'RUN-11 TEST_ONLY consumption order');
    if (!listedOrder.uuid) fail('FIXTURE_BINDING_INCOMPLETE', 'RUN-11 application order list omitted its UUID.');
    const details = await get(api, `/api/warehouse/consumption-orders/${encodeURIComponent(listedOrder.uuid)}`);
    const order = apiData(details.body);
    const item = findUnique(order?.items || [], (row) => Number(row.requested_quantity) === fixture.partialConsumption.requestedQuantity &&
      Number(row.fulfilled_quantity) === fixture.partialConsumption.initialFulfilledQuantity &&
      String(row.lote?.qr_code?.qr_code || '').toUpperCase() === fixture.partialConsumption.qrRef.toUpperCase(), 'RUN-11 ODC line');
    if (!Number.isInteger(Number(item.material_id)) || !Number.isInteger(Number(item.lote_id))) {
      fail('FIXTURE_BINDING_INCOMPLETE', 'RUN-11 order line omitted its material or lot identity.');
    }
    return { ...common, orderUuid: order.uuid, materialId: Number(item.material_id), lotId: Number(item.lote_id), lotQrCode: fixture.partialConsumption.qrRef };
  }

  if (runId === 'RUN-13') {
    const [queueResponse, shiftResponse] = await Promise.all([
      get(api, '/api/extrusion/queue'),
      get(api, '/api/extrusion/shifts/session/active'),
    ]);
    const queue = findUnique(apiItems(queueResponse.body), (row) => row.consumption_order_qr_id === fixture.sourceMix.qrRef &&
      String(row.status || '').toUpperCase() === 'ACTIVA', 'RUN-13 active TEST_ONLY extrusion queue');
    const shift = apiData(shiftResponse.body);
    if (!Number.isInteger(Number(queue.extruder_id)) || !Number.isInteger(Number(shift?.id))) {
      fail('FIXTURE_BINDING_INCOMPLETE', 'RUN-13 queue or active shift readback omitted an ID.');
    }
    return { ...common, extruderId: Number(queue.extruder_id), shiftSessionId: Number(shift.id), mixtureQrCode: fixture.sourceMix.qrRef };
  }

  if (runId === 'RUN-17') {
    const [racksResponse, loomsResponse, bomsResponse] = await Promise.all([
      get(api, '/api/telares/pti-racks'), get(api, '/api/telares/looms'), get(api, '/api/telares/boms'),
    ]);
    const rack = findUnique(apiItems(racksResponse.body), (row) => row.rack_code === fixture.access.rackRef, 'RUN-17 TEST_ONLY rack');
    const loom = findUnique(apiItems(loomsResponse.body), (row) => row.code === fixture.access.loomRef || row.name === fixture.access.loomRef, 'RUN-17 TEST_ONLY loom');
    const bom = findUnique(apiItems(bomsResponse.body), (row) => row.code === fixture.bom.code, 'RUN-17 TEST_ONLY BOM');
    return { ...common, loomId: Number(loom.id), rackId: Number(rack.id), bomId: Number(bom.id), rackQrCode: fixture.inputQr.qrRef };
  }

  if (runId === 'RUN-20') {
    const [specResponse, wipResponse] = await Promise.all([
      get(api, '/api/laminado/specifications'), get(api, '/api/laminado/wip-summary'),
    ]);
    const specification = findUnique(apiItems(specResponse.body), (row) => row.code === fixture.specification.code, 'RUN-20 active TEST_ONLY Laminado specification');
    const wip = apiData(wipResponse.body);
    const roll = findUnique(walkObjects(wip), (row) => Number(row.id) > 0 &&
      (row.qr_code === fixture.sourceRoll.qrRef || row.qr_code?.qr_code === fixture.sourceRoll.qrRef), 'RUN-20 TEST_ONLY source roll in Laminado WIP');
    const qrResults = await Promise.all(fixture.outputs.map((output) => readQrAndTrace(api, output.qrRef)));
    const areaIds = new Set(qrResults.map((item) => Number(item.qr.assigned_area_id)).filter(Number.isInteger));
    if (areaIds.size !== 1 || !Number.isInteger(Number(roll.bom_id)) || !Number.isInteger(Number(specification.id))) {
      fail('FIXTURE_BINDING_INCOMPLETE', 'RUN-20 source roll, spec or output QR readback omitted the compatible IDs.');
    }
    return {
      ...common,
      rollId: Number(roll.id),
      specificationId: Number(specification.id),
      bomId: Number(roll.bom_id),
      sourceQrCode: fixture.sourceRoll.qrRef,
      outputQrCodes: fixture.outputs.map((output) => output.qrRef),
      laminadoAreaId: [...areaIds][0],
    };
  }

  fail('RUN_EXECUTOR_UNAVAILABLE', `No application binding discovery is available for ${runId}.`);
}

async function get(api, path) {
  const result = await api.get(path);
  if (!result || result.status !== 200) fail('READ_API_FAILED', `Read-only application endpoint ${path} returned HTTP ${result?.status ?? 'unknown'}.`);
  return result;
}

async function readQrAndTrace(api, qrCode) {
  const lookup = await get(api, `/api/qrcodes/lookup/${encodeURIComponent(qrCode)}`);
  const lookupData = apiData(lookup.body);
  const qr = lookupData?.qr || lookupData?.qr_code || lookupData;
  if (!Number.isInteger(Number(qr?.id)) || Number(qr.id) <= 0) fail('QR_READBACK_INCOMPLETE', `Application QR lookup did not identify ${qrCode}.`);
  return Object.freeze({ qr, lookup: lookupData, trace: lookupData?.traceability_tree || lookupData?.traceabilityTree || null });
}

async function readRun11(api, binding) {
  const [orderResponse, lotResponse, qrTrace] = await Promise.all([
    get(api, `/api/warehouse/consumption-orders/${encodeURIComponent(binding.orderUuid)}`),
    get(api, `/api/warehouse/inventory/${encodeURIComponent(binding.materialId)}/lotes`),
    readQrAndTrace(api, binding.lotQrCode),
  ]);
  const lots = apiItems(lotResponse.body);
  const lot = lots.find((item) => Number(item.id) === Number(binding.lotId));
  if (!lot) fail('FIXTURE_NOT_FOUND', 'RUN-11 TEST_ONLY lot was not found through the application inventory API.');
  const order = apiData(orderResponse.body);
  const childQrCode = (order?.items || []).find((row) => Number(row.material_id) === Number(binding.materialId))?.child_qr?.qr_code;
  const childTrace = childQrCode ? (await readQrAndTrace(api, childQrCode)).trace : null;
  return { order, lot, parentTrace: qrTrace.trace, childQrCode, childTrace };
}

function assertRun11Before(snapshot, plan, binding) {
  const fixture = plan.fixtureValues.partialConsumption;
  if (!String(snapshot.order?.notes || '').includes(plan.namespace)) fail('FIXTURE_NAMESPACE_MISMATCH', 'RUN-11 order notes do not contain the exact TEST_ONLY namespace.');
  const item = (snapshot.order?.items || []).find((row) => Number(row.material_id) === Number(binding.materialId) &&
    (row.lote_id == null || Number(row.lote_id) === Number(binding.lotId)));
  if (!item || Number(item.requested_quantity) !== fixture.requestedQuantity || Number(item.fulfilled_quantity) !== fixture.initialFulfilledQuantity ||
      Number(snapshot.lot.available_amount) !== fixture.availableLotQuantity || Number(snapshot.lot.presentation_quantity || 0) !== 0 ||
      String(snapshot.lot.qr_code?.qr_code || snapshot.lot.qr_code || '').toUpperCase() !== binding.lotQrCode.toUpperCase()) {
    fail('RUN11_PRECONDITION_MISMATCH', 'RUN-11 ODC line, unpresented TEST_ONLY lot, or initial balances differ from the explicit fixture.');
  }
}

function assertRun11After(snapshot, plan, binding) {
  const fixture = plan.fixtureValues.partialConsumption;
  const rows = (snapshot.order?.items || []).filter((row) => Number(row.material_id) === Number(binding.materialId));
  const totalFulfilled = rows.reduce((sum, row) => sum + Number(row.fulfilled_quantity || 0), 0);
  const matchingChildQrs = rows.map((row) => row.child_qr?.qr_code).filter(Boolean);
  if (totalFulfilled !== fixture.expectedFulfilledQuantity || Number(snapshot.lot.available_amount) !== fixture.expectedLotBalance ||
      Number(snapshot.order?.items?.find((row) => Number(row.material_id) === Number(binding.materialId))?.requested_quantity) !== fixture.requestedQuantity ||
      matchingChildQrs.length !== 1 || matchingChildQrs.length !== new Set(matchingChildQrs).size ||
      matchingChildQrs[0] !== snapshot.childQrCode) {
    fail('RUN11_PERSISTENCE_MISMATCH', 'RUN-11 persisted order fulfillment, lot balance, or child-QR uniqueness differs from the expected partial result.');
  }
  const traceText = stableJson(snapshot.childTrace);
  if (!traceText || traceText === '{}' || !traceText.includes(binding.lotQrCode) || !traceText.includes(snapshot.childQrCode)) {
    fail('TRACEABILITY_READBACK_MISSING', 'RUN-11 readback did not prove the source lot QR to child QR traceability path.');
  }
}

async function readRun13(api, binding) {
  const encodedQr = encodeURIComponent(binding.mixtureQrCode);
  const [balance, logs, queue, shift, container, qrTrace] = await Promise.all([
    get(api, `/api/extrusion/mass-balance/${encodedQr}`),
    get(api, '/api/extrusion/scrap-logs?limit=200'),
    get(api, '/api/extrusion/queue'),
    get(api, '/api/extrusion/shifts/session/active'),
    get(api, `/api/extrusion/mix/containers/${encodedQr}`),
    readQrAndTrace(api, binding.mixtureQrCode),
  ]);
  return {
    balance: apiData(balance.body),
    logs: apiItems(logs.body),
    queue: apiItems(queue.body),
    shift: apiData(shift.body),
    container: apiData(container.body),
    trace: qrTrace.trace,
  };
}

function namespacedScrapLogs(snapshot, namespace, qrCode) {
  return snapshot.logs.filter((log) => log.from_mixture_qr_id === qrCode && String(log.notes || '').includes(namespace));
}

function assertRun13Before(snapshot, plan, binding) {
  if (Number(snapshot.balance?.remaining_mixture_kg) !== plan.fixtureValues.sourceMix.initialBalanceKg ||
      !snapshot.shift || !snapshot.shift.id || Number(snapshot.shift.id) !== Number(binding.shiftSessionId) ||
      !snapshot.queue.some((row) => row.consumption_order_qr_id === binding.mixtureQrCode && Number(row.extruder_id) === Number(binding.extruderId)) ||
      !snapshot.container?.containers?.some((container) => container.qr_code === binding.mixtureQrCode)) {
    fail('RUN13_PRECONDITION_MISMATCH', 'RUN-13 TEST_ONLY mix balance, active queue or authenticated shift does not match the fixture binding.');
  }
  if (namespacedScrapLogs(snapshot, plan.namespace, binding.mixtureQrCode).length) {
    fail('FIXTURE_NAMESPACE_ALREADY_USED', 'RUN-13 already has a persisted scrap record for this execution namespace.');
  }
}

function assertRun13After(snapshot, plan, binding) {
  const quantity = plan.fixtureValues.measurement.quantityKg;
  const rows = namespacedScrapLogs(snapshot, plan.namespace, binding.mixtureQrCode);
  if (rows.length !== 1 || Number(rows[0].actual_weight_kg) !== quantity || rows[0].estimated_weight_kg != null ||
      rows[0].actual_weight_method !== 'PESAJE_DIRECTO' || Number(snapshot.balance?.remaining_mixture_kg) !== plan.fixtureValues.sourceMix.expectedBalanceKg ||
      Number(snapshot.balance?.actual_scrap_kg) < quantity) {
    fail('RUN13_PERSISTENCE_MISMATCH', 'RUN-13 measured synthetic log or persisted mixture balance does not reconcile exactly once.');
  }
  if (!stableJson(snapshot.trace) || stableJson(snapshot.trace) === '{}' || !stableJson(snapshot.trace).includes(binding.mixtureQrCode)) {
    fail('TRACEABILITY_READBACK_MISSING', 'RUN-13 readback did not return source QR traceability.');
  }
}

async function readRun17(api, binding) {
  const [racks, looms, boms, wip, qrTrace] = await Promise.all([
    get(api, '/api/telares/pti-racks'),
    get(api, '/api/telares/looms'),
    get(api, '/api/telares/boms'),
    get(api, '/api/telares/wip-summary'),
    readQrAndTrace(api, binding.rackQrCode),
  ]);
  const findId = (rows, id) => apiItems(rows.body).find((item) => Number(item.id) === Number(id));
  const rack = findId(racks, binding.rackId);
  const loom = findId(looms, binding.loomId);
  const bom = findId(boms, binding.bomId);
  if (!rack || !loom || !bom) fail('FIXTURE_NOT_FOUND', 'RUN-17 TEST_ONLY rack, loom or BOM was not found through the Telares application APIs.');
  return { rack, loom, bom, wip: apiData(wip.body), trace: qrTrace.trace };
}

function assertRun17Before(snapshot, plan) {
  const fixture = plan.fixtureValues;
  const ptiId = Number(snapshot.rack.current_pti_product_id);
  const supportedPtis = Array.isArray(snapshot.loom.supported_pti_types) ? snapshot.loom.supported_pti_types.map(Number) : [];
  const supportedBoms = Array.isArray(snapshot.loom.supported_bom_ids) ? snapshot.loom.supported_bom_ids.map(Number) : [];
  const activeRunBomId = Number(snapshot.loom.active_run?.bom_id ?? snapshot.loom.activeRun?.bom_id ?? 0);
  if (snapshot.rack.rack_code !== fixture.access.rackRef ||
      snapshot.rack.qr_code !== fixture.inputQr.qrRef ||
      snapshot.rack.currentPtiProduct?.code !== fixture.scannedPti.code ||
      snapshot.rack.is_active !== true || Number(snapshot.rack.current_quantity) < 1 ||
      snapshot.rack.destination_route !== 'TELARES_ROLLO' ||
      snapshot.loom.is_active !== true ||
      (supportedPtis.length > 0 && !supportedPtis.includes(ptiId)) ||
      (supportedBoms.length > 0 && !supportedBoms.includes(Number(snapshot.bom.id))) ||
      (activeRunBomId > 0 && activeRunBomId !== Number(snapshot.bom.id)) ||
      snapshot.bom.code !== fixture.bom.code ||
      snapshot.bom.is_active !== true || snapshot.bom.is_provisional === true ||
      Number(snapshot.bom.subarea_id || 0) !== Number(snapshot.loom.subarea_id || 0) ||
      Number(snapshot.rack.destination_subarea_id || 0) !== Number(snapshot.loom.subarea_id || 0) ||
      (snapshot.bom.items || []).some((item) => item.ptiProduct?.code === fixture.scannedPti.code) ||
      !(snapshot.bom.items || []).some((item) => item.ptiProduct?.code === fixture.compatiblePti.code) ||
      !Array.isArray(snapshot.trace) || snapshot.trace.length === 0) {
    fail('RUN17_PRECONDITION_MISMATCH', 'RUN-17 active TEST_ONLY rack/BOM/PTI compatibility readback does not match the explicit fixture.');
  }
}

function assertRun17After(before, after) {
  if (fingerprint(before) !== fingerprint(after)) fail('RUN17_MUTATION_DETECTED', 'Rejected incompatible scan changed the persisted rack, loom, WIP, QR or traceability snapshot.');
}

async function readRun20(api, binding, plan) {
  const [specification, wip, sourceQrTrace, outputQrTraces] = await Promise.all([
    get(api, `/api/laminado/specifications/${encodeURIComponent(binding.specificationId)}`),
    get(api, '/api/laminado/wip-summary'),
    readQrAndTrace(api, binding.sourceQrCode),
    Promise.all(binding.outputQrCodes.map((qrCode) => readQrAndTrace(api, qrCode))),
  ]);
  const spec = apiData(specification.body);
  const wipSummary = apiData(wip.body);
  const recipeReference = plan?.fixtureValues?.specification?.materials?.[0]?.materialRef;
  const recipeLines = (spec?.materials || []).filter((line) => line?.material?.internal_code === recipeReference);
  if (recipeLines.length !== 1 || !Number.isInteger(Number(recipeLines[0].material_id))) {
    fail('RUN20_RECIPE_READBACK_MISMATCH', 'RUN-20 exact TEST_ONLY recipe material did not resolve through the specification readback.');
  }
  const recipeLine = recipeLines[0];
  const recipeRows = (wipSummary?.warehouse_materials || []).filter((row) =>
    Number(row.material_id) === Number(recipeLine.material_id) && row.internal_code === recipeReference);
  const expectedRecipeQr = plan.fixtureValues.recipeWip.qrRef;
  const recipeQrTrace = await readQrAndTrace(api, expectedRecipeQr);
  return {
    specification: spec,
    wip: wipSummary,
    recipeWip: Object.freeze({
      materialId: Number(recipeLine.material_id),
      internalCode: recipeReference,
      rows: recipeRows.map((row) => Object.freeze({
        id: Number(row.id), qrCode: String(row.qr_code || ''), amountKg: Number(row.amount_kg),
      })),
      totalKg: Number(recipeRows.reduce((sum, row) => sum + Number(row.amount_kg || 0), 0).toFixed(3)),
    }),
    recipeQr: recipeQrTrace.qr,
    recipeQrLookup: recipeQrTrace.lookup,
    recipeQrTrace: recipeQrTrace.trace,
    sourceQr: sourceQrTrace.qr,
    sourceLookup: sourceQrTrace.lookup,
    sourceTrace: sourceQrTrace.trace,
    outputQrs: outputQrTraces.map((item) => item.qr),
    outputLookups: outputQrTraces.map((item) => item.lookup),
    outputTraces: outputQrTraces.map((item) => item.trace),
  };
}

function assertRun20Before(snapshot, plan, binding) {
  const fixture = plan.fixtureValues;
  const requirements = snapshot.specification?.loom_roll_requirements || {};
  const allowedBoms = (requirements.allowed_bom_ids || []).map(Number);
  const max = Number(requirements.max_outputs_per_input || 1);
  const wipText = stableJson(snapshot.wip);
  const recipe = fixture.specification.materials[0];
  const expectedRecipeKg = Number(fixture.recipeWip.initialKg);
  if (snapshot.specification?.is_active !== true || max < fixture.outputs.length ||
      !String(snapshot.specification?.code || '').includes(plan.namespace) ||
      !allowedBoms.includes(Number(binding.bomId)) ||
      !wipText.includes(binding.sourceQrCode) ||
      snapshot.specification?.materials?.filter((line) => line?.material?.internal_code === recipe.materialRef).length !== 1 ||
      Math.abs(Number(snapshot.specification?.materials?.find((line) => line?.material?.internal_code === recipe.materialRef)?.quantity) - Number(recipe.quantity)) > 0.0005 ||
      snapshot.recipeWip?.internalCode !== fixture.recipeWip.materialInternalCode ||
      snapshot.recipeWip?.rows?.length !== 1 ||
      snapshot.recipeWip?.rows?.[0]?.qrCode !== fixture.recipeWip.qrRef ||
      Math.abs(Number(snapshot.recipeWip?.totalKg) - expectedRecipeKg) > 0.0005 ||
      snapshot.recipeQr?.qr_code !== fixture.recipeWip.qrRef || snapshot.recipeQr?.is_active !== true ||
      !['ASSIGNED', 'ACTIVE'].includes(String(snapshot.recipeQr?.status || '').toUpperCase()) ||
      !Array.isArray(snapshot.recipeQrTrace) || snapshot.recipeQrTrace.length === 0 ||
      String(snapshot.sourceLookup?.operational_routing?.current_stage || '').toUpperCase() !== 'LAMINADO' ||
      snapshot.outputQrs.some((qr) => qr.entity_type || qr.entity_id || qr.is_active !== true ||
        !['UNASSIGNED', 'ASSIGNED', 'GENERATED', 'AVAILABLE'].includes(String(qr.status || '').toUpperCase()) ||
        Number(qr.assigned_area_id) !== Number(binding.laminadoAreaId))) {
    fail('RUN20_PRECONDITION_MISMATCH', 'RUN-20 active spec, Laminado custody, BOM compatibility or virgin-output QR readback differs from the fixture.');
  }
}

function assertRun20After(before, snapshot, plan, binding) {
  const qrs = snapshot.outputQrs.map((qr) => String(qr.qr_code || qr.code || '').toUpperCase());
  const qrIds = snapshot.outputQrs.map((qr) => Number(qr.id));
  const expected = binding.outputQrCodes.map((qr) => String(qr).toUpperCase());
  const expectedRecipeKg = Number(plan.fixtureValues.recipeWip.initialKg);
  const recipeAfterKg = Number(snapshot.recipeWip?.totalKg || 0);
  if (new Set(qrs).size !== expected.length || expected.some((qr) => !qrs.includes(qr)) ||
      new Set(qrIds).size !== expected.length || snapshot.outputQrs.some((qr) => qr.is_active !== true ||
        Number(qr.current_area_id) !== Number(binding.laminadoAreaId)) ||
      snapshot.outputTraces.some((trace, index) => !stableJson(trace).includes(binding.sourceQrCode) || !stableJson(trace).includes(expected[index])) ||
      !String(snapshot.specification?.code || '').includes(plan.namespace) ||
      Math.abs(Number(before.recipeWip?.totalKg) - expectedRecipeKg) > 0.0005 ||
      Math.abs(Number(before.recipeWip?.totalKg) - recipeAfterKg - expectedRecipeKg) > 0.0005 ||
      snapshot.recipeWip?.rows?.length !== 0 ||
      snapshot.recipeQr?.qr_code !== plan.fixtureValues.recipeWip.qrRef ||
      snapshot.recipeQr?.is_active !== false || String(snapshot.recipeQr?.status || '').toUpperCase() !== 'CONSUMED' ||
      !Array.isArray(snapshot.recipeQrTrace) || snapshot.recipeQrTrace.length === 0) {
    fail('RUN20_TRACEABILITY_MISMATCH', 'RUN-20 output genealogy or single 0.150 kg recipe WIP consumption did not persist exactly once.');
  }
}

const READERS = Object.freeze({ 'RUN-11': readRun11, 'RUN-13': readRun13, 'RUN-17': readRun17, 'RUN-20': readRun20 });
const ASSERT_BEFORE = Object.freeze({ 'RUN-11': assertRun11Before, 'RUN-13': assertRun13Before, 'RUN-17': assertRun17Before, 'RUN-20': assertRun20Before });
const ASSERT_AFTER = Object.freeze({ 'RUN-11': assertRun11After, 'RUN-13': assertRun13After, 'RUN-17': assertRun17After, 'RUN-20': assertRun20After });

function createPlaywrightApiClient(page) {
  if (!page || typeof page.evaluate !== 'function') fail('PLAYWRIGHT_PAGE_REQUIRED', 'A live Playwright page with the authorized authenticated UI session is required.');
  return Object.freeze({
    get(path) { return requestThroughPage(page, 'GET', path); },
  });
}

async function requestThroughPage(page, method, path) {
  if (method !== 'GET' || !String(path).startsWith('/api/')) fail('HTTP_SCOPE_REJECTED', 'Industrial API adapter permits read-only GET requests to relative /api/ paths.');
  return page.evaluate(async ({ apiOrigin, method, path, payload, extraHeaders }) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(new URL(path, apiOrigin).toString(), {
      method,
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token },
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { apiOrigin: API_ORIGIN, method, path });
}

const UI_LOCATOR_METHODS = Object.freeze([
  'click', 'dblclick', 'fill', 'press', 'selectOption', 'check', 'uncheck', 'setInputFiles',
  'isVisible', 'isEnabled', 'count', 'waitFor', 'textContent', 'getAttribute',
]);

function wrapLocator(locator, visibleActions) {
  if (!locator) fail('UI_LOCATOR_UNAVAILABLE', 'Visible UI locator was not created.');
  const wrapped = {};
  for (const method of UI_LOCATOR_METHODS) {
    if (typeof locator[method] === 'function') wrapped[method] = (...args) => {
      if (['click', 'dblclick', 'fill', 'press', 'selectOption', 'check', 'uncheck', 'setInputFiles'].includes(method)) {
        visibleActions.push(Object.freeze({ method }));
      }
      return locator[method](...args);
    };
  }
  for (const method of ['first', 'last', 'nth', 'filter', 'getByRole', 'getByLabel', 'getByText', 'getByPlaceholder', 'getByTestId', 'locator']) {
    if (typeof locator[method] === 'function') wrapped[method] = (...args) => wrapLocator(locator[method](...args), visibleActions);
  }
  return Object.freeze(wrapped);
}

function createVisibleUiDriver(page, visibleActions = []) {
  if (!page) fail('PLAYWRIGHT_PAGE_REQUIRED', 'A live Playwright page is required for visible UI operations.');
  const methods = ['getByRole', 'getByLabel', 'getByText', 'getByPlaceholder', 'getByTestId', 'locator'];
  const driver = {};
  for (const method of methods) {
    if (typeof page[method] === 'function') driver[method] = (...args) => wrapLocator(page[method](...args), visibleActions);
  }
  return Object.freeze(driver);
}

function createUiWriteObserver(page, expectedRequest, visibleActions = []) {
  if (typeof page.on !== 'function' || typeof page.off !== 'function') fail('PLAYWRIGHT_EVENTS_REQUIRED', 'Playwright request/response event observation is required.');
  const recordsByRequest = new Map();
  const unexpected = [];
  const isWrite = (method) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  const onRequest = (request) => {
    const url = new URL(request.url());
    if (url.origin !== API_ORIGIN || !isWrite(request.method())) return;
    let body = null;
    try { body = request.postData() ? JSON.parse(request.postData()) : null; } catch { body = null; }
    const headers = request.headers();
    const record = {
      method: String(request.method()).toUpperCase(),
      path: `${url.pathname}${url.search}`,
      resourceType: request.resourceType(),
      body,
      bodyFingerprint: fingerprint(body),
      idempotencyKey: headers['idempotency-key'] || headers['Idempotency-Key'] || null,
      status: null,
      responseBody: null,
      resolveResponse: null,
      precededVisibleAction: visibleActions.length > 0,
    };
    record.responsePromise = new Promise((resolve) => { record.resolveResponse = resolve; });
    recordsByRequest.set(request, record);
    if (record.method !== expectedRequest.method || url.pathname !== expectedRequest.path || !['fetch', 'xhr'].includes(record.resourceType) || !record.precededVisibleAction) {
      unexpected.push(record);
    }
  };
  const onResponse = async (response) => {
    const record = recordsByRequest.get(response.request());
    if (!record) return;
    record.status = Number(response.status());
    try { record.responseBody = await response.json(); } catch { record.responseBody = null; }
    record.resolveResponse(record);
  };
  const onRequestFailed = (request) => {
    const record = recordsByRequest.get(request);
    if (!record) return;
    record.failed = true;
    record.failureText = request.failure()?.errorText || 'request failed';
    record.resolveResponse(record);
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);
  const waitForObservedResponse = (record, timeoutMs = 10000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('Timed out waiting for the UI operation response.'), { code: 'UI_RESPONSE_NOT_OBSERVED' })), timeoutMs);
    record.responsePromise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
  return Object.freeze({
    async finish({ allowRequestFailure = false } = {}) {
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
      const records = [...recordsByRequest.values()];
      if (unexpected.length) fail('UNEXPECTED_UI_WRITE', 'Visible UI callback emitted a write outside the exact expected application endpoint.');
      if (!records.length) fail('UI_OPERATION_NOT_EMITTED', 'The visible UI callback did not emit the expected API write.');
      await Promise.all(records.map((record) => waitForObservedResponse(record)));
      if (records.some((record) => record.path !== expectedRequest.path || record.method !== expectedRequest.method)) {
        fail('UNEXPECTED_UI_WRITE', 'Visible UI callback emitted an unexpected write.');
      }
      if (!allowRequestFailure && records.some((record) => record.failed)) {
        fail('UI_OPERATION_TRANSPORT_FAILED', 'The visible UI request did not receive an application response.');
      }
      return records;
    },
    dispose() { page.off('request', onRequest); page.off('response', onResponse); page.off('requestfailed', onRequestFailed); },
  });
}

async function performVisibleUiOperation({ page, uiOperation, runId, plan, binding, request, attempt = 1, allowRequestFailure = false }) {
  if (typeof uiOperation !== 'function') fail('VISIBLE_UI_CALLBACK_REQUIRED', `${runId} requires a callback that operates visible controls in the authenticated UI.`);
  const visibleActions = [];
  const observer = createUiWriteObserver(page, request, visibleActions);
  try {
    await uiOperation(Object.freeze({
      ui: createVisibleUiDriver(page, visibleActions), runId, plan, binding,
      expectedRequest: Object.freeze({ method: request.method, path: request.path }), attempt,
    }));
  } catch (error) {
    observer.dispose();
    throw error;
  }
  return observer.finish({ allowRequestFailure });
}

function assertObservedRequest(record, request, { allowRequestFailure = false } = {}) {
  if (record.method !== request.method || record.path !== request.path || stableJson(record.body) !== stableJson(request.payload)) {
    fail('UI_REQUEST_CONTRACT_MISMATCH', 'Observed visible UI request does not match the approved scenario payload and endpoint.');
  }
  if (allowRequestFailure && record.failed) return;
  if (Number(record.status) !== Number(request.expectedStatus)) {
    fail('OPERATION_STATUS_UNEXPECTED', `Visible UI operation returned HTTP ${record.status}; expected ${request.expectedStatus}.`);
  }
  if (request.expectedErrorCode) {
    const bodyCode = apiData(record.responseBody)?.code || record.responseBody?.code || record.responseBody?.error?.code;
    if (bodyCode !== request.expectedErrorCode) fail('EXPECTED_REJECTION_MISSING', `Visible UI operation did not return ${request.expectedErrorCode}.`);
  }
}

async function runFirstVisibleUiOperationWithDroppedResponse({ page, uiOperation, runId, plan, binding, request }) {
  if (typeof page.route !== 'function' || typeof page.unroute !== 'function') fail('PLAYWRIGHT_ROUTE_HOOK_REQUIRED', 'RUN-20 requires a Playwright response-loss hook around the real UI request.');
  const exactUrl = new URL(request.path, API_ORIGIN).toString();
  let forwardedResponse = null;
  let forwardedCount = 0;
  const handler = async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== API_ORIGIN || requestUrl.pathname !== request.path || route.request().method() !== request.method) {
      await route.continue();
      return;
    }
    forwardedCount += 1;
    const upstream = await route.fetch();
    if (Number(upstream.status()) !== Number(request.expectedStatus)) {
      await route.fulfill({ response: upstream });
      return;
    }
    let body = null;
    try { body = await upstream.json(); } catch { body = null; }
    forwardedResponse = Object.freeze({ status: Number(upstream.status()), body });
    // This forwards only the POST that the visible submit button already
    // emitted. The backend response is read as evidence, then dropped to the
    // browser to exercise the UI's retained same-payload idempotency key.
    await route.abort('connectionreset');
  };
  await page.route(exactUrl, handler);
  let records;
  try {
    records = await performVisibleUiOperation({ page, uiOperation, runId, plan, binding, request, attempt: 1, allowRequestFailure: true });
  } finally {
    await page.unroute(exactUrl, handler);
  }
  if (forwardedCount !== 1 || !forwardedResponse || forwardedResponse.status !== request.expectedStatus || records.length !== 1 || !records[0].failed) {
    fail('RUN20_RESPONSE_LOSS_NOT_PROVEN', 'RUN-20 did not observe exactly one UI-originated backend success followed by a dropped browser response.');
  }
  return Object.freeze({ record: records[0], backendResponse: forwardedResponse });
}

function assertIdempotentReplay({ firstRecord, replay } = {}) {
  const firstIdempotencyKey = firstRecord?.idempotencyKey;
  if (firstRecord?.failed !== true || !firstIdempotencyKey || replay?.idempotencyKey !== firstIdempotencyKey ||
      !firstRecord.bodyFingerprint || replay?.bodyFingerprint !== firstRecord.bodyFingerprint ||
      apiData(replay?.responseBody)?.idempotent_replay !== true) {
    fail('IDEMPOTENCY_REPLAY_UNVERIFIED', 'RUN-20 visible retry did not preserve the first request body/key and return the saved idempotent result.');
  }
  return true;
}

async function executeIndustrialScenario({
  runId,
  plan,
  binding,
  page,
  api = createPlaywrightApiClient(page),
  expectedInstanceId = readIndustrialExpectedInstanceId(),
  preflight = industrialGlobalSetup,
  uiOperation,
  uiRetryOperation,
} = {}) {
  if (!Object.prototype.hasOwnProperty.call(ROUTES, runId) || !Object.prototype.hasOwnProperty.call(RUNS, runId)) {
    fail('RUN_EXECUTOR_UNAVAILABLE', `No mounted application path is available for ${runId}; RUN-14 remains blocked.`);
  }
  if (runId === 'RUN-11') {
    fail('RUN11_DEDICATED_RUNNER_REQUIRED', 'The generic executor is disabled for RUN-11. Use the reviewed visible RUN-11 v2 runner to verify the authorized 500 = 250 + 250 flow and its second compatible operation.');
  }
  if (!plan || plan.format !== FORMAT || plan.formatVersion !== VERSION || plan.runId !== runId ||
      plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || plan.fixtureValues?.testOnly !== true || plan.databaseWrites !== false) {
    fail('FIXTURE_PLAN_BLOCKED', 'A complete versioned TEST_ONLY plan is required before any application operation.');
  }
  const identity = buildFixtureIdentity(runId, plan.executionKey);
  if (plan.fixtureId !== identity.fixtureId || plan.namespace !== identity.namespace) fail('FIXTURE_NAMESPACE_MISMATCH', 'Fixture ID/namespace is not bound to the execution key.');
  if (!page || typeof page.url !== 'function' || new URL(page.url()).origin !== UI_ORIGIN) {
    fail('UI_ORIGIN_REJECTED', `Authenticated Playwright page must be on ${UI_ORIGIN}.`);
  }

  // Current visible flows prevent these requested scenarios from reaching the
  // backend operation. Do not replace the missing UI control with direct API
  // requests or manipulate React state to cross its guards.
  if (runId === 'RUN-13') fail('UI_FLOW_CONTRACT_MISMATCH', 'The visible shift-close flow measures unassigned MERMA_COLOR, excluded from per-mixture getMassBalance; rack ingress is estimated and final-mix closure uses a different category/reason. None proves the RUN-13 OPERATIVA scrap against its mix QR and input/output balance.');
  if (runId === 'RUN-17') fail('UI_GUARD_BLOCKS_NEGATIVE_SCENARIO', 'RUN-17 incompatible rack/PTI is filtered by the visible Telares scanner and submit is disabled by selectedRacksCompatible, so the UI cannot emit the intended backend rejection.');
  if (typeof uiOperation !== 'function') fail('VISIBLE_UI_CALLBACK_REQUIRED', `${runId} requires a callback that operates visible controls in the authenticated UI.`);
  if (runId === 'RUN-20' && typeof uiRetryOperation !== 'function') fail('VISIBLE_UI_RETRY_CALLBACK_REQUIRED', 'RUN-20 requires a second visible UI action to verify idempotent replay.');
  if (runId === 'RUN-20' && (typeof page.route !== 'function' || typeof page.unroute !== 'function')) fail('PLAYWRIGHT_ROUTE_HOOK_REQUIRED', 'RUN-20 requires a Playwright route hook to drop only the first UI-originated response and preserve the backend commit as evidence.');

  await preflight();
  const health = await get(api, '/api/health/test-target');
  const target = assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
  const auth = await get(api, '/api/auth/me');
  const actor = verifyRole(auth.body, ROUTES[runId].role);

  const resolvedBinding = binding || await discoverFixtureBinding(runId, plan, api);
  requireTestOnlyBinding(resolvedBinding, plan);
  const reader = READERS[runId];
  const before = await reader(api, resolvedBinding, plan);
  ASSERT_BEFORE[runId](before, plan, resolvedBinding);
  const request = buildOperationRequest(runId, plan, resolvedBinding);
  assertAllowedActionIfExposed(before, request.path, request.expectedActions);

  let firstRecord;
  let firstBackendResponse;
  if (runId === 'RUN-20') {
    const first = await runFirstVisibleUiOperationWithDroppedResponse({ page, uiOperation, runId, plan, binding: resolvedBinding, request });
    firstRecord = first.record;
    firstBackendResponse = first.backendResponse;
    assertObservedRequest(firstRecord, request, { allowRequestFailure: true });
    if (!firstRecord.idempotencyKey) fail('IDEMPOTENCY_KEY_MISSING', 'RUN-20 visible form did not send its generated Idempotency-Key header.');
  } else {
    const firstAttempt = await performVisibleUiOperation({ page, uiOperation, runId, plan, binding: resolvedBinding, request, attempt: 1 });
    if (firstAttempt.length !== 1) fail('UI_OPERATION_COUNT_MISMATCH', `${runId} expected exactly one visible UI operation, observed ${firstAttempt.length}.`);
    firstRecord = firstAttempt[0];
    firstBackendResponse = Object.freeze({ status: firstRecord.status, body: firstRecord.responseBody });
    assertObservedRequest(firstRecord, request);
  }
  const observations = [Object.freeze({ method: firstRecord.method, path: firstRecord.path,
    status: firstBackendResponse.status, browserResponseDropped: Boolean(firstRecord.failed),
    bodyFingerprint: firstRecord.bodyFingerprint,
    idempotencyKeyFingerprint: firstRecord.idempotencyKey ? fingerprint(firstRecord.idempotencyKey) : null })];

  let operationResponse = firstBackendResponse.body;
  if (runId === 'RUN-20') {
    const replayAttempts = await performVisibleUiOperation({ page, uiOperation: uiRetryOperation, runId, plan, binding: resolvedBinding, request, attempt: 2 });
    if (replayAttempts.length !== 1) fail('UI_RETRY_COUNT_MISMATCH', `RUN-20 expected one visible UI retry, observed ${replayAttempts.length}.`);
    const replay = replayAttempts[0];
    assertObservedRequest(replay, request);
    assertIdempotentReplay({ firstRecord, replay });
    observations.push(Object.freeze({ method: replay.method, path: replay.path, status: replay.status,
      retry: true, bodyFingerprint: replay.bodyFingerprint,
      idempotencyKeyFingerprint: fingerprint(replay.idempotencyKey) }));
    const expectedOutputs = plan.fixtureValues.outputs;
    const measuredExactly = (observed) => Array.isArray(observed) && observed.length === expectedOutputs.length &&
      expectedOutputs.every((expectedOutput) => observed.some((output) =>
        String(output.qr_code || output.virgin_qr_code || '').toUpperCase() === expectedOutput.qrRef.toUpperCase() &&
        Number(output.meters ?? output.meters_out) === expectedOutput.metersOut &&
        Number(output.weight_kg ?? output.weight_out_kg) === expectedOutput.weightKg));
    if (!measuredExactly(apiData(firstBackendResponse.body)?.outputs) || !measuredExactly(apiData(replay.responseBody)?.outputs)) {
      fail('RUN20_OUTPUT_MEASUREMENTS_MISMATCH', 'RUN-20 first visible operation/replay did not return the exact synthetic QR, meter and weight measurements.');
    }
    const consumedExactly = (body) => {
      const rows = apiData(body)?.consumed_materials;
      return Array.isArray(rows) && rows.length === 1 &&
        Number(rows[0].material_id) === Number(before.recipeWip.materialId) &&
        Math.abs(Number(rows[0].consumed_kg) - Number(plan.fixtureValues.recipeWip.initialKg)) <= 0.0005;
    };
    if (!consumedExactly(firstBackendResponse.body) || !consumedExactly(replay.responseBody)) {
      fail('RUN20_RECIPE_CONSUMPTION_RESPONSE_MISMATCH', 'RUN-20 commit/replay did not report the exact one-time TEST_ONLY recipe consumption.');
    }
  }

  const after = await reader(api, resolvedBinding, plan);
  if (runId === 'RUN-17') ASSERT_AFTER[runId](before, after);
  else ASSERT_AFTER[runId](before, after, plan, resolvedBinding);

  return Object.freeze({
    status: 'EXECUTED_AWAITING_ORCHESTRATOR_REVIEW',
    runId,
    namespace: plan.namespace,
    target,
    actor,
    observations,
    beforeFingerprint: fingerprint(before),
    afterFingerprint: fingerprint(after),
    operationResponse: apiData(operationResponse),
    evidence: after,
    fixtureBinding: Object.freeze({ fixtureId: resolvedBinding.fixtureId, namespace: resolvedBinding.fixtureNamespace, readSource: resolvedBinding.readSource }),
    certified: false,
  });
}

module.exports = {
  UI_ORIGIN,
  API_ORIGIN,
  TEST_ONLY_MARKER,
  ROUTES,
  buildOperationRequest,
  discoverFixtureBinding,
  assertAllowedActionIfExposed,
  createPlaywrightApiClient,
  createVisibleUiDriver,
  createUiWriteObserver,
  runFirstVisibleUiOperationWithDroppedResponse,
  assertIdempotentReplay,
  readRun20,
  assertRun20Before,
  assertRun20After,
  executeIndustrialScenario,
};
