'use strict';

const {
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  RUN_CONTRACTS,
  IndustrialRunFixtureError,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');
const { ReceiveMaterialSchema } = require('../../backend/src/modules/reception/dto/reception.dto');
const { verifyTargetIdentity } = require('./industrial-runs-01-04-05-09-15.executor.v1.cjs');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';

const SCENARIO_EXECUTION_GAPS = Object.freeze({
  'RUN-01': Object.freeze({ available: Object.freeze(['POST /api/reception', 'POST /api/qr/batches', 'GET /api/qr/codes', 'POST /api/extrusion/mix', 'POST /api/extrusion/rack/scan', 'Telares load/run/finish routes', 'GET /api/traceability/scan/:qrCode']), missing: Object.freeze(['No single composed endpoint; the current operation is a sequence of the listed UI/API routes.']), blockers: Object.freeze(['Use only receipt quantity/presentation and actual material/location/unit references from the sealed TEST_ONLY fixture and live catalogs; the DTO cost fields will be zero.', 'Active formula/WIP, compatible extruder/PTI, loom/BOM, configured route and planned/observed meters/weight must come from seeder and application readback.']), }),
  'RUN-04': Object.freeze({ available: Object.freeze(['POST /api/extrusion/mix/container-qr/validate', 'POST /api/extrusion/mix', 'GET /api/extrusion/queue', 'GET /api/traceability/scan/:qrCode']), missing: Object.freeze(['The mix route does not return allowed_actions; authorization is enforced by route permission, temporary Admin/Superadmin approval, and active shift.']), blockers: Object.freeze(['Requires active formula with backend-reported available ingredients, distinct QR-generator output, open shift, and live temporary approval through the UI.']), }),
  'RUN-05': Object.freeze({ available: Object.freeze(['POST /api/extrusion/mix/container-qr/validate', 'POST /api/extrusion/mix', 'GET /api/extrusion/queue', 'GET /api/traceability/scan/:qrCode']), missing: Object.freeze(['No multiple-container-specific endpoint; current mix route supports container_count and container_qr_codes, but does not return allowed_actions.']), blockers: Object.freeze(['Requires active formula/WIP availability, at least two distinct QR-generator outputs, open shift, and live temporary Admin/Superadmin approval.']), }),
  'RUN-09': Object.freeze({ available: Object.freeze(['GET /api/extrusion/queue', 'GET /api/extrusion/racks', 'POST /api/extrusion/racks', 'POST /api/extrusion/rack/scan', 'GET /api/extrusion/mass-balance/:mixQr']), missing: Object.freeze(['No dedicated rack-change command; current `/rack/scan` performs compatible-capacity allocation, which supports the scenario by producing persisted output across distinct racks.']), blockers: Object.freeze(['Seeder must supply active queue and PTI with confirmed net unit weight; create distinct TEST_ONLY racks with capacity from fixture and QR generator; use explicit TEST_ONLY synthetic weight derived from that PTI standard, and verify persisted allocations.']), }),
  'RUN-15': Object.freeze({ available: Object.freeze(['GET /api/corte/process-demand-options?destination_area_code=...', 'POST /api/corte/process-orders', 'POST /api/corte/process-pickup-scan', 'GET /api/corte/process-orders', 'GET /api/traceability/scan/:qrCode']), missing: Object.freeze([]), blockers: Object.freeze(['Seeder must supply a TEST_ONLY roll whose active BOM route permits its exact next stage and an active compatible specification returned by `process-demand-options`; route/FIFO checks remain backend-authoritative.']), }),
});

// These are the current route/controller contracts. `allowedAction` is present
// only when traceability scan publishes that capability; other operations use
// the explicit route ACL described by `access` and are verified by real HTTP
// observations after an authenticated UI action.
const ROUTE_ADAPTERS = Object.freeze({
  'RUN-01': Object.freeze({
    receipt: Object.freeze({ method: 'POST', path: '/api/reception', access: 'ADMIN_ALM|ADMIN_ALMACEN; ReceiveMaterialSchema', requestFields: Object.freeze(['qr_code_value', 'material_id', 'location_id', 'unit_id', 'quantity', 'presentation_quantity', 'presentation_unit', 'folio', 'unit_cost', 'total_cost']), allowedAction: null }),
    qrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'requireQrBatchManager + qr.generate|qr.create', requestFields: Object.freeze(['quantity', 'assigned_area_id?', 'area_code?', 'nomenclature_prefix?', 'notes?']), allowedAction: null }),
    qrBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/codes?search={nomenclature_prefix}', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    mix: Object.freeze({ method: 'POST', path: '/api/extrusion/mix', access: 'extrusion.formulas.manage + temporary Admin/Superadmin approval + open shift', requestFields: Object.freeze(['formula_id', 'output_color?', 'preparation_id?', 'container_count', 'container_qr_codes', 'extruder_id?', 'inputs', 'notes?']), allowedAction: null }),
    queues: Object.freeze({ method: 'GET', path: '/api/extrusion/queue', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    ptiIngress: Object.freeze({ method: 'POST', path: '/api/extrusion/rack/scan', access: 'authenticated Extrusion route + open shift', requestFields: Object.freeze(['rack_qr?', 'new_rack_qr_codes?', 'pti_material_id', 'quantity', 'weight_kg', 'unit_weight_kg?', 'mixture_qr', 'notes?']), allowedAction: null }),
    loomInput: Object.freeze({ method: 'POST', path: '/api/telares/looms/:id/load-floor-wip', access: 'Telares area route', requestFields: Object.freeze(['wip_item_id', 'spools_to_load', 'bom_id?']), allowedAction: null }),
    loomStart: Object.freeze({ method: 'POST', path: '/api/telares/runs/start', access: 'Telares area route', requestFields: Object.freeze(['loom_id', 'bom_id', 'shift', 'meters_planned', 'weight_planned_kg?', 'notes?']), allowedAction: null }),
    loomFinishRoll: Object.freeze({ method: 'POST', path: '/api/telares/runs/finish-roll', access: 'Telares area route', requestFields: Object.freeze(['run_id', 'meters', 'weight_kg', 'custom_route?', 'notes?', 'idempotency_key?', 'virgin_qr_code?']), allowedAction: null }),
    qrRead: Object.freeze({ method: 'GET', path: '/api/traceability/scan/:qrCode', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: 'TRACEABILITY_ACTIONS_FROM_QR_SCAN' }),
  }),
  'RUN-04': Object.freeze({
    // Pre-run provisioning only. These routes are exercised from visible UI
    // controls by the isolated prerequisite setup spec; they do not execute
    // the RUN-04 mixing scenario.
    setupMaterialQrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'protected ADMIN_ALM; active area ALMACEN; qr.generate|qr.create', requestFields: Object.freeze(['quantity:1', 'area_code:ALMACEN', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    setupContainerQrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'protected ADMIN_ALM; active area EXTRUSION; qr.generate|qr.create', requestFields: Object.freeze(['quantity:1', 'area_code:EXTRUSION', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    setupBatchPrintPreview: Object.freeze({ method: 'POST', path: '/api/qr/batches/:id/print-preview', access: 'QR generator UI automatic thermal label preview; no physical print', requestFields: Object.freeze(['label_size']), allowedAction: null }),
    setupReceipt: Object.freeze({ method: 'POST', path: '/api/reception', access: 'protected ADMIN_ALM|ADMIN_ALMACEN; ReceiveMaterialSchema', requestFields: Object.freeze(['qr_code_value', 'material_id', 'location_id', 'unit_id', 'quantity:500', 'presentation_quantity:500', 'presentation_unit:KG', 'folio:run namespace', 'unit_cost:0', 'total_cost:0']), allowedAction: null }),
    setupBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/batches/:id', access: 'authenticated qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupMaterialsReadback: Object.freeze({ method: 'GET', path: '/api/materials', access: 'authenticated warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLocationsReadback: Object.freeze({ method: 'GET', path: '/api/locations', access: 'authenticated locations.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupInventoryReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/inventory', access: 'authenticated inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLotsReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/inventory/:material_id/lotes', access: 'authenticated lotes.view|inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLotDetailReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/lotes/:id', access: 'authenticated lotes.detail|lotes.view|inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupQrLookup: Object.freeze({ method: 'GET', path: '/api/qr/lookup/:qrCode', access: 'authenticated qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupFormulaReadback: Object.freeze({ method: 'GET', path: '/api/extrusion/formulas', access: 'protected authorized global Admin; extrusion.formulas.view|extrusion.formulas.read', requestFields: Object.freeze([]), allowedAction: null }),
    qrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'requireQrBatchManager + qr.generate|qr.create', requestFields: Object.freeze(['quantity:1', 'assigned_area_id?', 'area_code:EXTRUSION', 'nomenclature_prefix?', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    qrBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/codes?search={nomenclature_prefix}', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    validateContainer: Object.freeze({ method: 'POST', path: '/api/extrusion/mix/container-qr/validate', access: 'extrusion.formulas.manage', requestFields: Object.freeze(['qr_code']), allowedAction: null }),
    mix: Object.freeze({ method: 'POST', path: '/api/extrusion/mix', access: 'extrusion.formulas.manage + temporary Admin/Superadmin approval + open shift', requestFields: Object.freeze(['formula_id', 'output_color?', 'preparation_id?', 'container_count:1', 'container_qr_codes:1', 'extruder_id?', 'inputs', 'notes?']), allowedAction: null }),
    queueReadback: Object.freeze({ method: 'GET', path: '/api/extrusion/queue', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    qrReadback: Object.freeze({ method: 'GET', path: '/api/traceability/scan/:qrCode', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: 'CONSUME_IN_PROCESS' }),
  }),
  'RUN-05': Object.freeze({
    // Pre-run provisioning only. These routes are exercised from visible UI
    // controls by the isolated prerequisite setup spec; they do not execute
    // the RUN-05 mixing scenario.
    setupMaterialQrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'protected ADMIN_ALM; active area ALMACEN; qr.generate|qr.create', requestFields: Object.freeze(['quantity:1', 'area_code:ALMACEN', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    setupContainerQrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'protected ADMIN_ALM; active area EXTRUSION; qr.generate|qr.create', requestFields: Object.freeze(['quantity:2', 'area_code:EXTRUSION', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    setupBatchPrintPreview: Object.freeze({ method: 'POST', path: '/api/qr/batches/:id/print-preview', access: 'QR generator UI automatic thermal label preview; no physical print', requestFields: Object.freeze(['label_size']), allowedAction: null }),
    setupReceipt: Object.freeze({ method: 'POST', path: '/api/reception', access: 'protected ADMIN_ALM|ADMIN_ALMACEN; ReceiveMaterialSchema', requestFields: Object.freeze(['qr_code_value', 'material_id', 'location_id', 'unit_id', 'quantity:500', 'presentation_quantity:500', 'presentation_unit:KG', 'folio:run namespace', 'unit_cost:0', 'total_cost:0']), allowedAction: null }),
    setupBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/batches/:id', access: 'authenticated qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupMaterialsReadback: Object.freeze({ method: 'GET', path: '/api/materials', access: 'authenticated warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLocationsReadback: Object.freeze({ method: 'GET', path: '/api/locations', access: 'authenticated locations.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupInventoryReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/inventory', access: 'authenticated inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLotsReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/inventory/:material_id/lotes', access: 'authenticated lotes.view|inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupLotDetailReadback: Object.freeze({ method: 'GET', path: '/api/warehouse/lotes/:id', access: 'authenticated lotes.detail|lotes.view|inventory.view|warehouse.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupQrLookup: Object.freeze({ method: 'GET', path: '/api/qr/lookup/:qrCode', access: 'authenticated qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    setupFormulaReadback: Object.freeze({ method: 'GET', path: '/api/extrusion/formulas', access: 'protected authorized global Admin; extrusion.formulas.view|extrusion.formulas.read', requestFields: Object.freeze([]), allowedAction: null }),
    qrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'requireQrBatchManager + qr.generate|qr.create', requestFields: Object.freeze(['quantity:container_count', 'assigned_area_id?', 'area_code:EXTRUSION', 'nomenclature_prefix?', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    qrBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/codes?search={nomenclature_prefix}', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    validateContainer: Object.freeze({ method: 'POST', path: '/api/extrusion/mix/container-qr/validate', access: 'extrusion.formulas.manage', requestFields: Object.freeze(['qr_code']), allowedAction: null }),
    mix: Object.freeze({ method: 'POST', path: '/api/extrusion/mix', access: 'extrusion.formulas.manage + temporary Admin/Superadmin approval + open shift', requestFields: Object.freeze(['formula_id', 'output_color?', 'preparation_id?', 'container_count:2..10', 'container_qr_codes:container_count', 'extruder_id?', 'inputs', 'notes?']), allowedAction: null }),
    queueReadback: Object.freeze({ method: 'GET', path: '/api/extrusion/queue', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    qrReadback: Object.freeze({ method: 'GET', path: '/api/traceability/scan/:qrCode', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: 'CONSUME_IN_PROCESS' }),
  }),
  'RUN-09': Object.freeze({
    qrBatch: Object.freeze({ method: 'POST', path: '/api/qr/batches', access: 'requireQrBatchManager + qr.generate|qr.create', requestFields: Object.freeze(['quantity:needed virgin racks', 'assigned_area_id?', 'area_code:EXTRUSION', 'nomenclature_prefix?', 'notes:TEST_ONLY namespace']), allowedAction: null }),
    qrBatchReadback: Object.freeze({ method: 'GET', path: '/api/qr/codes?search={nomenclature_prefix}', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: null }),
    activeQueue: Object.freeze({ method: 'GET', path: '/api/extrusion/queue', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    rackInventory: Object.freeze({ method: 'GET', path: '/api/extrusion/racks', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    createRack: Object.freeze({ method: 'POST', path: '/api/extrusion/racks', access: 'authenticated Extrusion route; virgin registered QR required', requestFields: Object.freeze(['virgin_qr_code', 'max_capacity?']), allowedAction: null }),
    scanRack: Object.freeze({ method: 'POST', path: '/api/extrusion/rack/scan', access: 'authenticated Extrusion route + open shift', requestFields: Object.freeze(['rack_qr?', 'new_rack_qr_codes?', 'pti_material_id', 'quantity', 'weight_kg', 'unit_weight_kg?', 'mixture_qr', 'notes?']), allowedAction: null }),
    massBalance: Object.freeze({ method: 'GET', path: '/api/extrusion/mass-balance/:mixQr', access: 'authenticated Extrusion route', requestFields: Object.freeze([]), allowedAction: null }),
    qrReadback: Object.freeze({ method: 'GET', path: '/api/traceability/scan/:qrCode', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: 'TRANSFER_TO_AREA' }),
  }),
  'RUN-15': Object.freeze({
    eligibleRollsAndSpecs: Object.freeze({ method: 'GET', path: '/api/corte/process-demand-options?destination_area_code={serverRoute}', access: 'requireCorte', requestFields: Object.freeze([]), allowedAction: null }),
    createOrder: Object.freeze({ method: 'POST', path: '/api/corte/process-orders', access: 'requireCorte; active destination specification', requestFields: Object.freeze(['destination_area_code', 'specification_id', 'requested_roll_count', 'notes', 'is_urgent?', 'urgent_reason?']), allowedAction: null }),
    pickup: Object.freeze({ method: 'POST', path: '/api/corte/process-pickup-scan', access: 'requireProcess; FIFO, route, next_allowed_stage and active compatible order enforced in service', requestFields: Object.freeze(['qr_code', 'destination_area_code?']), allowedAction: null }),
    qrActionReadback: Object.freeze({ method: 'GET', path: '/api/traceability/scan/:qrCode', access: 'qr.read', requestFields: Object.freeze([]), allowedAction: 'TRANSFER_TO_AREA' }),
    orderReadback: Object.freeze({ method: 'GET', path: '/api/corte/process-orders', access: 'requireCorteOrLaminado', requestFields: Object.freeze([]), allowedAction: null }),
  }),
});

function fail(code, message) {
  throw new IndustrialRunFixtureError(code, message);
}

function assertLocalApiOrigin(value = API_ORIGIN) {
  let parsed;
  try { parsed = new URL(value); } catch { fail('API_ORIGIN_INVALID', 'The QA API origin is invalid.'); }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== '4001') {
    fail('API_ORIGIN_OUT_OF_SCOPE', 'The adapter only permits the authorized loopback industrial QA API.');
  }
  return parsed.origin;
}

function qrAllowedActions(scanResponse) {
  const body = scanResponse?.body || scanResponse;
  const result = body?.message || body?.data?.message || body?.data || body;
  const actions = result?.mobile_context?.allowed_actions;
  if (!Array.isArray(actions)) fail('QR_ALLOWED_ACTIONS_MISSING', 'The traceability scan did not return mobile_context.allowed_actions.');
  return actions.map((action) => String(action?.key || '').toUpperCase()).filter(Boolean);
}

function requireQrAction(scanResponse, actionKey) {
  const normalized = String(actionKey || '').trim().toUpperCase();
  if (!normalized || !qrAllowedActions(scanResponse).includes(normalized)) {
    fail('QR_ACTION_NOT_ALLOWED', `The backend QR scan does not allow ${normalized || 'the requested operation'}.`);
  }
  return Object.freeze({ source: 'BACKEND_QR_SCAN', actionKey: normalized });
}

function requireRunContract(runId) {
  const key = String(runId || '').trim().toUpperCase();
  if (!RUN_CONTRACTS[key]) fail('RUN_NOT_ASSIGNED', 'No adapter contract is assigned to this run.');
  return key;
}

function getScenarioAdapterReadiness(runId) {
  const key = requireRunContract(runId);
  return Object.freeze({ runId: key, routes: ROUTE_ADAPTERS[key], gaps: SCENARIO_EXECUTION_GAPS[key] });
}

function requireExecutionNamespace(namespace) {
  const value = String(namespace || '');
  if (!/^TFQA-ORCH-V1-RUN(?:01|04|05|09|15)-[A-F0-9-]{36}$/.test(value)) {
    fail('FIXTURE_NAMESPACE_INVALID', 'A unique versioned TEST_ONLY namespace is required for this execution.');
  }
  return value;
}

function declaredWriteRoute(runId, method, pathname) {
  const contract = ROUTE_ADAPTERS[requireRunContract(runId)];
  const requestedMethod = String(method || '').toUpperCase();
  const normalizedPath = String(pathname || '').split('?')[0];
  return Object.values(contract).some((route) => {
    if (route.method !== requestedMethod) return false;
    const pattern = route.path.split('?')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z0-9_]+/g, '[^/]+');
    return new RegExp(`^${pattern}$`).test(normalizedPath);
  }) || (['RUN-01', 'RUN-04', 'RUN-05'].includes(String(runId).toUpperCase())
    && requestedMethod === 'POST' && normalizedPath === '/api/auth/authorize-extrusion-mix');
}

function createDeterministicFixtureReferences(blueprint) {
  const runId = requireRunContract(blueprint?.runId);
  if (blueprint.testOnlyMarker !== FIXTURE_MARKER) fail('FIXTURE_SCOPE_MISMATCH', 'A versioned TEST_ONLY fixture blueprint is required.');
  requireExecutionNamespace(blueprint.namespace);
  return Object.freeze({
    runId,
    namespace: blueprint.namespace,
    receiptFolio: `${blueprint.namespace}-RECEIPT`,
    routeOrderNote: `${blueprint.namespace}-CUSTODY`,
    extrusionNote: `${blueprint.namespace}-EXTRUSION`,
    loomNote: `${blueprint.namespace}-TELARES`,
    qrCodesMustComeFrom: 'AUTHORIZED_QR_GENERATOR',
    materialFormulaAndBOMMustComeFrom: 'LIVE_APPLICATION_READBACK',
  });
}

function buildQrBatchPayload({ runId, blueprint, quantity, areaCode, assignedAreaId } = {}) {
  const id = requireRunContract(runId);
  if (!blueprint || blueprint.runId !== id || blueprint.testOnlyMarker !== FIXTURE_MARKER) fail('FIXTURE_SCOPE_MISMATCH', 'QR generation must bind to this run’s TEST_ONLY blueprint.');
  const namespace = requireExecutionNamespace(blueprint.namespace);
  const count = Number(quantity);
  const area = String(areaCode || '').trim().toUpperCase();
  if (!Number.isInteger(count) || count < 1 || count > 10 || !['ALMACEN', 'EXTRUSION'].includes(area)) {
    fail('QR_BATCH_SCOPE_INVALID', 'Synthetic QR generation is limited to 1–10 run-scoped labels assigned to ALMACEN or EXTRUSION.');
  }
  if (assignedAreaId != null && (!Number.isInteger(Number(assignedAreaId)) || Number(assignedAreaId) < 1)) {
    fail('QR_BATCH_AREA_INVALID', 'The optional assigned area must be a live positive area ID.');
  }
  const executionSuffix = String(blueprint.executionKey || '').replace(/-/g, '').slice(0, 18);
  if (!/^[A-F0-9]{18}$/i.test(executionSuffix)) fail('EXECUTION_KEY_INVALID', 'QR nomenclature requires the UUID from the run blueprint.');
  return Object.freeze({
    quantity: count,
    ...(assignedAreaId == null ? {} : { assigned_area_id: Number(assignedAreaId) }),
    area_code: area,
    nomenclature_prefix: `TFQA${id.replace('-', '')}-${executionSuffix}`,
    notes: `[${FIXTURE_MARKER}:${namespace}] generated through the authorized QR application route.`,
  });
}

function buildZeroCostReceptionPayload({ blueprint, material, location, locationArea, unit, testOnlyMaterialEvidence, qrBatch, qrCodeReadback, qrCode, quantity, presentationQuantity, presentationUnit, folio } = {}) {
  const namespace = requireExecutionNamespace(blueprint?.namespace);
  const materialId = Number(material?.id);
  const locationId = Number(location?.id);
  const unitId = Number(unit?.id);
  const qr = String(qrCode || '').trim();
  const batchNotes = String(qrBatch?.notes || '');
  const qrRow = (Array.isArray(qrCodeReadback) ? qrCodeReadback : []).find((row) => String(row?.qr_code || '').toUpperCase() === qr.toUpperCase());
  const qrStatus = String(qrRow?.status || '').toUpperCase();
  const locationAreaValid = Number(locationArea?.id) > 0 && Number(location?.area_id) === Number(locationArea.id)
    && locationArea.is_active !== false && String(locationArea.code || '').toUpperCase() === 'ALMACEN';
  const batchValid = Number(qrBatch?.id) > 0 && String(qrBatch?.assigned_area?.code || '').toUpperCase() === 'ALMACEN'
    && batchNotes.includes(FIXTURE_MARKER) && batchNotes.includes(namespace);
  const evidenceValid = testOnlyMaterialEvidence?.verified === true
    && testOnlyMaterialEvidence.marker === FIXTURE_MARKER
    && testOnlyMaterialEvidence.namespace === namespace
    && Number(testOnlyMaterialEvidence.materialId) === materialId
    && testOnlyMaterialEvidence.source === 'AUTHORIZED_TEST_ONLY_SEEDER';
  if (blueprint.runId !== 'RUN-01' || !evidenceValid || !Number.isInteger(materialId) || materialId < 1
      || material?.is_active === false || !Number.isInteger(locationId) || locationId < 1
      || location?.is_active === false || !locationAreaValid
      || !Number.isInteger(unitId) || unitId < 1 || unit?.is_active === false
      || !batchValid || !qr || !qrRow || Number(qrRow.batch_id) !== Number(qrBatch.id)
      || qrRow.is_active === false || !['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(qrStatus)
      || String(qrRow.assigned_area?.code || '').toUpperCase() !== 'ALMACEN'
      || !String(folio || '').includes(namespace)) {
    fail('RECEPTION_FIXTURE_PREFLIGHT_INVALID', 'Receipt requires a live active TEST_ONLY-seeded material/location/unit, a QR returned by the authorized generator, and a namespaced folio.');
  }
  const payload = {
    qr_code_value: qr,
    material_id: materialId,
    location_id: locationId,
    unit_id: unitId,
    quantity,
    presentation_quantity: presentationQuantity,
    presentation_unit: presentationUnit,
    folio: String(folio),
    notes: `[${FIXTURE_MARKER}:${namespace}] Synthetic receipt; no supplier or financial charge.`,
    unit_cost: 0,
    total_cost: 0,
  };
  const parsed = ReceiveMaterialSchema.safeParse(payload);
  if (!parsed.success) fail('RECEPTION_DTO_INVALID', 'Synthetic receipt does not satisfy the current reception DTO and package-count invariant.');
  return Object.freeze(parsed.data);
}

function buildMixPayload({ formulaDetails, uiPayload, validatedContainerQrCodes, executionNamespace } = {}) {
  requireExecutionNamespace(executionNamespace);
  if (!formulaDetails || Number(formulaDetails.id) !== Number(uiPayload?.formula_id) || formulaDetails.is_active === false || formulaDetails.all_materials_available !== true) {
    fail('MIX_FORMULA_NOT_READY', 'Mixing requires the selected active formula and sufficient backend-reported ingredient availability.');
  }
  const count = Number(uiPayload?.container_count);
  const requestedCodes = Array.isArray(uiPayload?.container_qr_codes) ? uiPayload.container_qr_codes.map((qr) => String(qr || '').trim()) : [];
  const validated = new Set((Array.isArray(validatedContainerQrCodes) ? validatedContainerQrCodes : [])
    .filter((row) => row?.available === true).map((row) => String(row.qr_code || '').trim()));
  if (!Number.isInteger(count) || count < 1 || count > 10 || count !== requestedCodes.length ||
      new Set(requestedCodes.map((code) => code.toUpperCase())).size !== count ||
      requestedCodes.some((code) => !code || !validated.has(code))) {
    fail('MIX_CONTAINER_PREFLIGHT_INVALID', 'Every distinct container QR must have a current successful backend validation.');
  }
  if (!Array.isArray(uiPayload.inputs) || !uiPayload.inputs.every((row) => row?.qr_code && Number(row.material_id) > 0 && Number(row.quantity) > 0)) {
    fail('MIX_INPUTS_INVALID', 'Mix inputs must be the exact validated values selected from live formula/WIP data.');
  }
  for (const input of uiPayload.inputs) {
    const eligibleItem = (formulaDetails.items || []).find((item) =>
      (item.allowed_material_ids || [item.material_id]).map(Number).includes(Number(input.material_id)));
    const fifoRow = eligibleItem?.fifo_qrs?.find((row) => String(row.qr_code || '').toUpperCase() === String(input.qr_code || '').toUpperCase());
    if (!fifoRow || Number(input.quantity) > Number(fifoRow.amount)) {
      fail('MIX_INPUT_NOT_BACKEND_ELIGIBLE', 'Every mix input must be a formula-eligible FIFO QR with sufficient backend-reported balance.');
    }
  }
  const notes = `${String(uiPayload.notes || '').trim()}${uiPayload.notes ? ' | ' : ''}[${FIXTURE_MARKER}:${executionNamespace}]`;
  return Object.freeze({
    formula_id: Number(formulaDetails.id),
    ...(uiPayload.output_color ? { output_color: uiPayload.output_color } : {}),
    ...(uiPayload.preparation_id ? { preparation_id: Number(uiPayload.preparation_id) } : {}),
    container_count: count,
    container_qr_codes: Object.freeze(requestedCodes),
    ...(uiPayload.extruder_id ? { extruder_id: Number(uiPayload.extruder_id) } : {}),
    inputs: Object.freeze(uiPayload.inputs.map((row) => Object.freeze({
      qr_code: String(row.qr_code), quantity: Number(row.quantity), material_id: Number(row.material_id),
    }))),
    ...(Array.isArray(uiPayload.silo_inputs) ? { silo_inputs: Object.freeze(uiPayload.silo_inputs) } : {}),
    notes,
  });
}

function buildSyntheticPtiIngress({ queue, pti, quantity, measurement, rackQr, newRackQrCodes = [], executionNamespace } = {}) {
  requireExecutionNamespace(executionNamespace);
  const pieces = Number(quantity);
  const measuredKg = Number(measurement?.value);
  const unitWeightKg = Number(pti?.net_unit_weight_kg);
  if (!queue?.consumption_order_qr_id || String(queue.status).toUpperCase() !== 'ACTIVA' ||
      !Number.isInteger(pieces) || pieces < 1 || !Number.isFinite(measuredKg) || measuredKg <= 0 ||
      String(measurement.unit || '').toLowerCase() !== 'kg' || measurement.marker !== FIXTURE_MARKER ||
      measurement.provenance !== MEASUREMENT_PROVENANCE || measurement.physicalMeasurement !== false ||
      !Number.isInteger(Number(pti?.id)) || Number(pti.id) < 1 || !Number.isFinite(unitWeightKg) || unitWeightKg <= 0) {
    fail('SYNTHETIC_PTI_INGRESS_INVALID', 'Rack ingress requires the active queue, linked PTI standard and explicit non-physical TEST_ONLY kg measurement.');
  }
  const rackCodes = Array.isArray(newRackQrCodes) ? newRackQrCodes.map((code) => String(code || '').trim()) : [];
  if (new Set(rackCodes.map((code) => code.toUpperCase())).size !== rackCodes.length || rackCodes.some((code) => !code)) {
    fail('RACK_QR_SET_INVALID', 'New rack labels must be distinct, non-empty identities returned by the approved QR generator.');
  }
  return Object.freeze({
    ...(rackQr ? { rack_qr: String(rackQr) } : {}),
    new_rack_qr_codes: Object.freeze(rackCodes),
    pti_material_id: Number(pti.id),
    quantity: pieces,
    weight_kg: measuredKg,
    unit_weight_kg: unitWeightKg,
    mixture_qr: String(queue.consumption_order_qr_id),
    notes: `[${FIXTURE_MARKER}:${MEASUREMENT_PROVENANCE}:${executionNamespace}] Synthetic test reading; not a physical weighing.`,
  });
}

function buildSyntheticPtiOutputMeasurement({ pti, quantity, executionNamespace } = {}) {
  requireExecutionNamespace(executionNamespace);
  const pieces = Number(quantity);
  const unitWeightKg = Number(pti?.net_unit_weight_kg);
  if (pti?.is_active === false || !Number.isInteger(Number(pti?.id)) || Number(pti.id) < 1
      || !Number.isInteger(pieces) || pieces < 1 || !Number.isFinite(unitWeightKg) || unitWeightKg <= 0) {
    fail('SYNTHETIC_PTI_MEASUREMENT_SOURCE_INVALID', 'A synthetic rack-output measurement requires an active PTI catalog standard and positive integer piece count.');
  }
  return Object.freeze({
    kind: 'output',
    value: Number((pieces * unitWeightKg).toFixed(6)),
    unit: 'kg',
    marker: FIXTURE_MARKER,
    provenance: MEASUREMENT_PROVENANCE,
    physicalMeasurement: false,
    recordedBy: 'TEST_ONLY_FIXTURE',
    source: 'ACTIVE_PTI_CATALOG_NET_UNIT_WEIGHT',
    note: `[${FIXTURE_MARKER}:${MEASUREMENT_PROVENANCE}:${executionNamespace}] Synthetic value derived from the active PTI standard; not a physical weighing.`,
  });
}

function buildRackCreationPayload({ blueprint, qrCode, qrBatch, qrCodeReadback, maxCapacity } = {}) {
  const namespace = requireExecutionNamespace(blueprint?.namespace);
  const qr = String(qrCode || '').trim();
  const row = (Array.isArray(qrCodeReadback) ? qrCodeReadback : [])
    .find((candidate) => String(candidate?.qr_code || '').toUpperCase() === qr.toUpperCase());
  const batchNotes = String(qrBatch?.notes || '');
  const capacity = Number(maxCapacity);
  if (blueprint.runId !== 'RUN-09' || !qr || !row || row.is_active === false
      || Number(qrBatch?.id) < 1 || Number(row.batch_id) !== Number(qrBatch.id)
      || String(qrBatch?.assigned_area?.code || '').toUpperCase() !== 'EXTRUSION'
      || String(row.assigned_area?.code || '').toUpperCase() !== 'EXTRUSION'
      || !['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(String(row.status || '').toUpperCase())
      || !Number.isInteger(capacity) || capacity < 1
      || !batchNotes.includes(FIXTURE_MARKER) || !batchNotes.includes(namespace)) {
    fail('RACK_FIXTURE_PREFLIGHT_INVALID', 'Rack setup requires a live TEST_ONLY QR readback for this RUN-09 namespace and an explicit positive synthetic capacity.');
  }
  return Object.freeze({ virgin_qr_code: qr, max_capacity: capacity });
}

function buildProcessOrderPayload({ destinationAreaCode, activeSpecification, roll, notes = '', executionNamespace } = {}) {
  requireExecutionNamespace(executionNamespace);
  const destination = String(destinationAreaCode || '').trim().toUpperCase();
  const expectedNext = String(roll?.next_allowed_stage || '').trim().toUpperCase();
  const stageByDestination = { LAMINADO: 'LAMINADO', GLOBO: 'GLOBO' };
  if (!roll?.qr_code || roll.status !== 'DISPONIBLE' || roll.current_stage !== 'TELARES' ||
      !stageByDestination[destination] || expectedNext !== stageByDestination[destination] ||
      !activeSpecification || String(activeSpecification.destination_area_code || '').toUpperCase() !== destination ||
      Number(activeSpecification.id) < 1 ||
      !Array.isArray(activeSpecification.eligible_rolls) ||
      !activeSpecification.eligible_rolls.some((candidate) => String(candidate.qr_code || '').toUpperCase() === String(roll.qr_code).toUpperCase())) {
    fail('CUSTODY_ROUTE_PREFLIGHT_INVALID', 'A process order requires a current available Telares roll, its backend-authorized next stage and an active destination specification.');
  }
  return Object.freeze({
    destination_area_code: destination,
    specification_id: Number(activeSpecification.id),
    requested_roll_count: 1,
    notes: `${String(notes).trim()}${notes ? ' | ' : ''}[${FIXTURE_MARKER}:${executionNamespace}]`,
  });
}

function buildProcessPickupPayload({ roll, destinationAreaCode, traceabilityScan } = {}) {
  if (!roll?.qr_code || !['LAMINADO', 'GLOBO'].includes(String(destinationAreaCode || '').toUpperCase())) {
    fail('CUSTODY_PICKUP_INPUT_INVALID', 'A current traveler QR and a supported process destination are required.');
  }
  requireQrAction(traceabilityScan, 'TRANSFER_TO_AREA');
  return Object.freeze({ qr_code: String(roll.qr_code), destination_area_code: String(destinationAreaCode).toUpperCase() });
}

function matchesFixtureBinding(postData, fixtureNamespace, fixtureBindings) {
  const body = String(postData || '');
  if (body.includes(fixtureNamespace) && body.includes(FIXTURE_MARKER)) return true;
  let parsed;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  return (Array.isArray(fixtureBindings) ? fixtureBindings : []).some((binding) => {
    if (binding && typeof binding === 'object' && typeof binding.field === 'string'
        && Object.prototype.hasOwnProperty.call(binding, 'value')) {
      return parsed && Object.prototype.hasOwnProperty.call(parsed, binding.field)
        && String(parsed[binding.field]) === String(binding.value);
    }
    return String(binding || '').length > 0 && body.includes(String(binding));
  });
}

async function performApprovedUiStep({ page, runId, step, fixtureNamespace, endpoint, action, fixtureBindings = [], targetIdentity, expectedInstanceId, timeoutMs = 30000 } = {}) {
  requireRunContract(runId);
  requireExecutionNamespace(fixtureNamespace);
  if (!targetIdentity || !expectedInstanceId) fail('TARGET_PREFLIGHT_UNVERIFIED', 'Pass the already-verified live target identity before the UI action.');
  verifyTargetIdentity(targetIdentity, expectedInstanceId);
  if (!page || typeof page.url !== 'function' || typeof page.waitForResponse !== 'function' || typeof page.on !== 'function' || typeof page.off !== 'function' || typeof action !== 'function') {
    fail('PLAYWRIGHT_PAGE_REQUIRED', 'A live Playwright page action is required; a direct API call cannot be reported as UI execution.');
  }
  if (new URL(page.url()).origin !== UI_ORIGIN) fail('UI_ORIGIN_OUT_OF_SCOPE', 'The action must run in the authorized local TraceFlow QA frontend.');
  const apiOrigin = assertLocalApiOrigin(endpoint?.origin || API_ORIGIN);
  const method = String(endpoint?.method || '').toUpperCase();
  const path = String(endpoint?.path || '').split('?')[0];
  if (!path.startsWith('/api/') || !['GET', 'POST', 'PUT', 'PATCH'].includes(method)) fail('ROUTE_CONTRACT_INVALID', 'The step must target a declared non-destructive application API route.');
  if (!declaredWriteRoute(runId, method, path)) fail('ROUTE_NOT_DECLARED_FOR_RUN', 'The API operation is not registered for this industrial scenario.');

  const apiRequests = [];
  const remoteRequests = [];
  const onRequest = (request) => {
    let url;
    try { url = new URL(request.url()); } catch { remoteRequests.push({ malformed: true }); return; }
    const requestMethod = String(request.method()).toUpperCase();
    if (url.origin === apiOrigin && url.pathname.startsWith('/api/')) {
      apiRequests.push({ origin: url.origin, path: url.pathname, method: requestMethod, request });
    } else if (url.origin !== UI_ORIGIN && url.origin !== apiOrigin) {
      remoteRequests.push({ origin: url.origin, method: requestMethod });
    }
  };

  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    const url = new URL(response.url());
    return url.origin === apiOrigin && url.pathname === path && String(request.method()).toUpperCase() === method;
  }, { timeout: timeoutMs });
  page.on('request', onRequest);
  try {
    await action(page);
    const response = await responsePromise;
    const responseRequest = response.request();
    const status = Number(response.status());
    if (remoteRequests.length) fail('OUTBOUND_SIDE_EFFECT_REJECTED', 'The UI action produced a request outside the approved local QA origins.');
    if (!Number.isInteger(status) || status < 200 || status >= 300) fail('UI_ROUTE_FAILED', `The UI route returned HTTP ${status || 'unknown'}.`);
    const routeObservation = apiRequests.find((item) => item.path === path && item.method === method && item.request === responseRequest);
    if (!routeObservation) fail('UI_ROUTE_OBSERVATION_MISSING', 'The expected route was not observed from the approved UI page.');
    if (method !== 'GET' && path !== '/api/auth/authorize-extrusion-mix') {
      const postData = String(responseRequest.postData() || '');
      if (!matchesFixtureBinding(postData, fixtureNamespace, fixtureBindings)) {
        fail('UI_FIXTURE_BINDING_MISSING', 'The UI write payload must carry this run namespace and TEST_ONLY marker.');
      }
    }
    if (apiRequests.some((item) => !['GET', 'HEAD', 'OPTIONS'].includes(item.method)
      && !declaredWriteRoute(runId, item.method, item.path))) {
      fail('UNDECLARED_UI_WRITE_REJECTED', 'The UI action emitted a mutating endpoint outside this scenario route contract.');
    }
    const requestObservations = apiRequests.map(({ origin, path: requestPath, method: requestMethod }) => ({ origin, path: requestPath, method: requestMethod }));
    if (!requestObservations.length || requestObservations.some((row) => !['GET', 'POST', 'PUT', 'PATCH'].includes(row.method))) {
      fail('HTTP_SCOPE_REJECTED', 'The UI session emitted a prohibited or unverified API request.');
    }
    return Object.freeze({
      step,
      fixtureNamespace,
      transport: 'APPROVED_UI',
      testOnlyMarker: FIXTURE_MARKER,
      completedThroughUi: true,
      httpStatus: status,
      uiOrigin: UI_ORIGIN,
      apiOrigin,
      requestObservations: Object.freeze(requestObservations),
      outboundSideEffects: Object.freeze([]),
    });
  } finally {
    page.off('request', onRequest);
  }
}

function assertSuccessfulRouteObservation({ origin, path, method, status } = {}) {
  assertLocalApiOrigin(origin);
  if (!String(path || '').startsWith('/api/') || !['GET', 'POST', 'PUT', 'PATCH'].includes(String(method || '').toUpperCase()) ||
      !Number.isInteger(Number(status)) || Number(status) < 200 || Number(status) >= 300) {
    fail('ROUTE_OBSERVATION_INVALID', 'The UI/API observation does not prove a successful in-scope application route.');
  }
  return true;
}

module.exports = {
  API_ORIGIN,
  UI_ORIGIN,
  ROUTE_ADAPTERS,
  SCENARIO_EXECUTION_GAPS,
  assertLocalApiOrigin,
  qrAllowedActions,
  requireQrAction,
  createDeterministicFixtureReferences,
  buildQrBatchPayload,
  buildZeroCostReceptionPayload,
  getScenarioAdapterReadiness,
  buildMixPayload,
  buildSyntheticPtiIngress,
  buildSyntheticPtiOutputMeasurement,
  buildRackCreationPayload,
  buildProcessOrderPayload,
  buildProcessPickupPayload,
  matchesFixtureBinding,
  performApprovedUiStep,
  assertSuccessfulRouteObservation,
};
