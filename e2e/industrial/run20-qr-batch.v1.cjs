'use strict';

// RUN-20's official TEST_ONLY QR provisioning is intentionally separate from
// the V2/V9 operational runners. It creates exactly one source, one WIP, and
// one two-label output batch through the authenticated QR application route.
const { TARGET_IDENTITY, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { assertIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const planContract = require('../../backend/src/scripts/qa-industrial-admin/run20-source-fixture-contract.v2.cjs');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const RUN_ID = 'RUN-20';
const MAX_BATCH_READBACK_ROWS = 50000;
const PAGE_SIZE = 500;
const BATCH_SPECS = Object.freeze([
  Object.freeze({ kind: 'sourceRoll', area: 'TELARES', prefix: 'CON', quantity: 1,
    namespaceSuffix: 'QR-SOURCE-TELARES', label: 'TELARES source roll label', refPath: 'sourceRoll.qrRef' }),
  Object.freeze({ kind: 'recipeWip', area: 'ALMACEN', prefix: 'ALM', quantity: 1,
    namespaceSuffix: 'QR-RECIPE-WIP-ALMACEN', label: 'ALMACEN recipe WIP label', refPath: 'recipeWip.qrRef' }),
  Object.freeze({ kind: 'outputs', area: 'LAMINADO', prefix: 'LAM', quantity: 2,
    namespaceSuffix: 'QR-OUTPUTS-LAMINADO', label: 'LAMINADO output labels', refPath: null }),
]);

function fail(code, message) { throw Object.assign(new Error(`RUN-20 QR provisioning refused: ${message}`), { code }); }
function requireThat(condition, code, message) { if (!condition) fail(code, message); }
function normalized(value) { return String(value ?? '').trim().toUpperCase(); }
function roleCode(value) { return normalized(value?.code || value?.name || value); }
function positiveId(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function responseData(body) {
  let value = body;
  for (let depth = 0; depth < 4 && value && !Array.isArray(value) && value.data !== undefined; depth += 1) value = value.data;
  return value;
}
function responseRows(value) {
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'codes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}
function permissionsOf(user) {
  return Array.isArray(user?.permissions) ? user.permissions.map((p) => normalized(p?.code || p).toLowerCase()) : [];
}
function expectedFixtureQr(plan, suffix) { return `TEST_ONLY-${plan.fixtureId}-${suffix}`.toUpperCase(); }

function assertRun20Plan(plan, expectedInstanceId) {
  try { planContract.assertPlan(plan); }
  catch (error) { fail('RUN20_PLAN_INVALID', `A valid sealed offline RUN-20 source plan is required (${error.code || 'invalid plan'}).`); }
  const key = String(plan?.executionKey || '').toUpperCase();
  const fixtureId = `TF-RUN-20-${key}`;
  const namespace = `TEST_ONLY:${fixtureId}`;
  const values = plan?.fixtureValues;
  requireThat(plan?.runId === RUN_ID && /^[A-F0-9]{10}$/.test(key) && plan?.fixtureId === fixtureId &&
    plan?.namespace === namespace && plan?.target?.database === TARGET_IDENTITY.database &&
    plan?.target?.host === TARGET_IDENTITY.host && Number(plan?.target?.port) === TARGET_IDENTITY.port &&
    plan?.target?.profile === TARGET_IDENTITY.profile && plan?.target?.runtimeRole === TARGET_IDENTITY.runtimeRole &&
    plan?.target?.owner === TARGET_IDENTITY.owner && plan?.target?.marker === TARGET_IDENTITY.marker &&
    plan?.target?.instanceId === expectedInstanceId && values?.testOnly === true &&
    values?.sourceRoll?.testOnly === true && values?.sourceRoll?.qrRef === expectedFixtureQr(plan, 'SOURCE-ROLL-QR') &&
    values?.recipeWip?.testOnly === true && values?.recipeWip?.qrRef === expectedFixtureQr(plan, 'LAMINADO-MATERIAL-QR') &&
    Array.isArray(values?.outputs) && values.outputs.length === 2,
  'RUN20_PLAN_INVALID', 'Target, TEST_ONLY namespace, source QR, WIP QR, or output plan differs.');
  values.outputs.forEach((output, index) => requireThat(output?.testOnly === true && output?.virgin === true &&
    output?.qrRef === expectedFixtureQr(plan, `OUTPUT-QR-${index + 1}`) &&
    output?.measurementProvenance === 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
  'RUN20_PLAN_OUTPUT_INVALID', `Output QR slot ${index + 1} is not bound to this sealed TEST_ONLY plan.`));
  return Object.freeze({ runId: RUN_ID, executionKey: key, fixtureId, namespace, planSha256: plan.planSha256,
    refs: Object.freeze({ sourceRoll: values.sourceRoll.qrRef, recipeWip: values.recipeWip.qrRef,
      outputs: Object.freeze(values.outputs.map((row) => row.qrRef)) }) });
}

function buildRun20QrBatchPayloads(plan, expectedInstanceId) {
  const identity = assertRun20Plan(plan, expectedInstanceId);
  return Object.freeze(BATCH_SPECS.map((spec) => Object.freeze({ ...spec, payload: Object.freeze({
    quantity: spec.quantity, area_code: spec.area, nomenclature_prefix: spec.prefix,
    notes: `[${identity.namespace}:${spec.namespaceSuffix}] TEST_ONLY RUN-20 ${spec.label}`,
  }) })));
}

function assertGlobalCreator(user, expectedActor) {
  const role = roleCode(user?.role?.code || user?.role);
  const userArea = normalized(user?.area?.code || user?.role?.area?.code);
  const areaId = user?.area?.id ?? user?.areaId ?? user?.role?.area_id ?? user?.role?.area?.id ?? null;
  requireThat(positiveId(user?.id) && role === 'ADMIN_GENERAL' && roleCode(expectedActor?.role) === 'ADMIN_GENERAL' &&
    userArea === '' && areaId == null && String(user?.username || '') === String(expectedActor?.username || '') &&
    /^qa_/i.test(String(user?.username || '')), 'RUN20_QR_CREATOR_IDENTITY_INVALID',
  'The live batch creator must match the protected global ADMIN_GENERAL QA actor.');
  try { assertIndustrialQrActor(user, 'ADMIN_GENERAL'); }
  catch { fail('RUN20_QR_CREATOR_ROLE_INVALID', 'The global QA actor did not prove QR generation authority.'); }
  requireThat(permissionsOf(user).includes('qr.read'), 'RUN20_QR_CREATOR_READ_INVALID',
    'The global QA actor must prove QR read access for batch readback.');
  return Object.freeze({ id: Number(user.id), username: String(user.username), role: 'ADMIN_GENERAL' });
}

function assertWarehouseReader(user, expectedActor) {
  const role = roleCode(user?.role?.code || user?.role);
  const area = normalized(user?.area?.code || user?.role?.area?.code);
  const areaId = user?.area?.id ?? user?.areaId ?? user?.role?.area_id ?? user?.role?.area?.id;
  requireThat(positiveId(user?.id) && role === 'ADMIN_ALM' && roleCode(expectedActor?.role) === 'ADMIN_ALM' &&
    area === 'ALMACEN' && positiveId(areaId) && String(user?.username || '') === String(expectedActor?.username || '') &&
    /^qa_/i.test(String(user?.username || '')) && permissionsOf(user).includes('qr.read'),
  'RUN20_QR_READER_IDENTITY_INVALID', 'The independent QA reader must prove ADMIN_ALM, ALMACEN, and qr.read.');
  return Object.freeze({ id: Number(user.id), username: String(user.username), role, area, areaId: Number(areaId) });
}

function exactArea(areas, requestedCode) {
  const matches = responseRows(areas).filter((area) => normalized(area?.code) === requestedCode && area?.is_active === true);
  requireThat(matches.length === 1 && positiveId(matches[0]?.id), 'RUN20_QR_AREA_INVALID',
    `Exactly one active ${requestedCode} area must be verified before QR generation.`);
  return Object.freeze({ id: Number(matches[0].id), code: requestedCode });
}

function assertBatchShape(batch, { batchId, notes, actorId, area, quantity }) {
  requireThat(Number(batch?.id) === Number(batchId) && positiveId(batch?.id) && String(batch?.notes || '') === notes &&
    Number(batch?.quantity) === quantity && Number(batch?.created_by?.id ?? batch?.created_by) === Number(actorId) &&
    Number(batch?.assigned_area?.id ?? batch?.assigned_area_id) === Number(area.id) &&
    normalized(batch?.assigned_area?.code) === area.code && batch?.assigned_area?.is_active !== false &&
    typeof batch?.batch_code === 'string' && batch.batch_code.length > 0,
  'RUN20_QR_BATCH_READBACK_INVALID', `The persisted ${area.code} batch did not match its actor, area, quantity, or TEST_ONLY namespace.`);
}

function assertQrTokens(tokens, { batchId, area, prefix, quantity }) {
  requireThat(Array.isArray(tokens) && tokens.length === quantity, 'RUN20_QR_TOKEN_READBACK_INVALID',
    `The ${area.code} batch readback did not return the exact label count.`);
  const seenIds = new Set(); const seenCodes = new Set();
  return Object.freeze(tokens.map((token) => {
    const id = Number(token?.qrCodeId ?? token?.id);
    const code = String(token?.industrialCode ?? token?.qr_code ?? '').trim();
    requireThat(positiveId(id) && !seenIds.has(id) && new RegExp(`^${prefix}-\\d{9}$`).test(code) &&
      !seenCodes.has(code) && normalized(token?.status) === 'UNASSIGNED' && token?.is_active !== false &&
      (token?.batch_id == null || Number(token.batch_id) === Number(batchId)) &&
      (token?.assigned_area_id == null || Number(token.assigned_area_id) === Number(area.id)) &&
      (token?.batch_assigned_area_id == null || Number(token.batch_assigned_area_id) === Number(area.id)),
    'RUN20_QR_TOKEN_READBACK_INVALID', `A ${area.code} QR is duplicate, non-virgin, inactive, or assigned elsewhere.`);
    seenIds.add(id); seenCodes.add(code);
    return Object.freeze({ id, code, status: 'UNASSIGNED' });
  }).sort((a, b) => a.id - b.id));
}

function assertAllowedGet(actor, route) {
  if (actor === 'global' && ['/api/health/test-target', '/api/auth/me', '/api/areas'].includes(route)) return;
  if (actor === 'global' && /^\/api\/qr\/batches\?limit=500&offset=\d+$/.test(route)) return;
  if (actor === 'global' && /^\/api\/qr\/batches\/\d+$/.test(route)) return;
  if (actor === 'warehouse' && route === '/api/auth/me') return;
  if (actor === 'warehouse' && /^\/api\/identity-requests\/available-codes\?limit=500&offset=\d+$/.test(route)) return;
  fail('RUN20_QR_HTTP_SCOPE_INVALID', 'Only target, actor, area, batch, and virgin-code reads are permitted.');
}

async function readAllQrBatches(request, firstResponse) {
  const data = responseData(firstResponse.body); const total = Number(data?.total); const firstRows = responseRows(data);
  requireThat(Number.isSafeInteger(total) && total >= 0 && total <= MAX_BATCH_READBACK_ROWS &&
    firstRows.length === Math.min(PAGE_SIZE, total), 'RUN20_QR_BATCH_LIST_INVALID', 'The batch listing must be complete and bounded.');
  const rows = [...firstRows];
  for (let offset = PAGE_SIZE; offset < total; offset += PAGE_SIZE) {
    const pageResponse = await request('global', 'GET', `/api/qr/batches?limit=500&offset=${offset}`);
    const page = responseData(pageResponse.body);
    requireThat(pageResponse.status === 200 && pageResponse.body?.success !== false && Number(page?.total) === total &&
      responseRows(page).length === Math.min(PAGE_SIZE, total - offset), 'RUN20_QR_BATCH_LIST_INVALID',
    'A batch listing page changed or failed verification.');
    rows.push(...responseRows(page));
  }
  requireThat(new Set(rows.map((row) => Number(row?.id))).size === rows.length, 'RUN20_QR_BATCH_LIST_INVALID',
    'The batch listing contains duplicate identities.');
  return rows;
}

async function readAvailableCodes(request) {
  const first = await request('warehouse', 'GET', '/api/identity-requests/available-codes?limit=500&offset=0');
  const data = responseData(first.body); const total = Number(data?.total);
  requireThat(first.status === 200 && first.body?.success !== false && Number.isSafeInteger(total) && total >= 0,
    'RUN20_QR_CODE_LIST_INVALID', 'The warehouse readback did not return a valid available-code count.');
  if (total <= PAGE_SIZE) return responseRows(data);
  const offset = total - PAGE_SIZE;
  const tailResponse = await request('warehouse', 'GET', `/api/identity-requests/available-codes?limit=500&offset=${offset}`);
  const tail = responseData(tailResponse.body);
  requireThat(tailResponse.status === 200 && tailResponse.body?.success !== false && Number(tail?.total) === total &&
    responseRows(tail).length === PAGE_SIZE, 'RUN20_QR_CODE_LIST_INVALID', 'The bounded warehouse readback changed.');
  return responseRows(tail);
}

async function performRun20QrBatches({ request, plan, expectedInstanceId, globalActor, warehouseActor, journal } = {}) {
  requireThat(typeof request === 'function' && typeof journal === 'function', 'RUN20_QR_ARGUMENTS_INVALID',
    'An authenticated application transport and durable event journal are required.');
  const identity = assertRun20Plan(plan, expectedInstanceId);
  const payloads = buildRun20QrBatchPayloads(plan, expectedInstanceId);
  const specsByKind = new Map(payloads.map((spec) => [spec.kind, spec]));
  const postCounts = new Map();
  const requestScoped = async (actor, method, route, body) => {
    if (method === 'GET') assertAllowedGet(actor, route);
    else {
      const spec = specsByKind.get(body?.notes?.includes('QR-SOURCE-TELARES') ? 'sourceRoll' :
        body?.notes?.includes('QR-RECIPE-WIP-ALMACEN') ? 'recipeWip' :
          body?.notes?.includes('QR-OUTPUTS-LAMINADO') ? 'outputs' : '');
      requireThat(method === 'POST' && actor === 'global' && route === '/api/qr/batches' && spec &&
        canonicalJson(body) === canonicalJson(spec.payload) && !postCounts.has(spec.kind),
      'RUN20_QR_HTTP_SCOPE_INVALID', 'Only one exact TEST_ONLY batch POST per RUN-20 role/area slot is permitted.');
      postCounts.set(spec.kind, 1);
    }
    return request(actor, method, route, body);
  };
  const get = async (actor, route) => {
    const response = await requestScoped(actor, 'GET', route);
    requireThat(response?.status === 200 && response?.body?.success !== false, 'RUN20_QR_READ_FAILED',
      `An authorized RUN-20 read failed (${route}).`);
    return response;
  };

  const health = await requestScoped('global', 'GET', '/api/health/test-target');
  assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
  const [creatorResponse, warehouseResponse, areasResponse, batchListResponse] = await Promise.all([
    get('global', '/api/auth/me'), get('warehouse', '/api/auth/me'), get('global', '/api/areas'),
    get('global', '/api/qr/batches?limit=500&offset=0'),
  ]);
  const creator = assertGlobalCreator(responseData(creatorResponse.body), globalActor);
  const warehouse = assertWarehouseReader(responseData(warehouseResponse.body), warehouseActor);
  requireThat(creator.id !== warehouse.id, 'RUN20_QR_ACTORS_NOT_DISTINCT', 'The creator and warehouse reader must be distinct accounts.');
  const areas = Object.freeze(Object.fromEntries(['TELARES', 'ALMACEN', 'LAMINADO'].map((code) => [code,
    exactArea(responseData(areasResponse.body), code)])));
  const existingBatches = await readAllQrBatches(requestScoped, batchListResponse);
  requireThat(payloads.every((spec) => !existingBatches.some((row) => String(row?.notes || '') === spec.payload.notes)),
    'RUN20_QR_BATCH_ALREADY_EXISTS', 'At least one exact TEST_ONLY batch namespace already exists; no duplicate is allowed.');

  const batchResults = Object.create(null);
  for (const spec of payloads) {
    const area = areas[spec.area];
    await journal({ event: 'QR_BATCH_DISPATCH_ARMED', runId: RUN_ID, batchKind: spec.kind,
      executionKey: identity.executionKey, planSha256: identity.planSha256,
      namespace: `${identity.namespace}:${spec.namespaceSuffix}`, actorId: creator.id, areaId: area.id,
      area: area.code, quantity: spec.quantity, payload: spec.payload });
    let posted;
    try { posted = await requestScoped('global', 'POST', '/api/qr/batches', spec.payload); }
    catch {
      await journal({ event: 'QR_BATCH_RESPONSE', runId: RUN_ID, batchKind: spec.kind, status: null, batchId: null });
      fail('RUN20_QR_POST_OUTCOME_UNCONFIRMED', `The ${spec.area} batch POST did not return; do not retry.`);
    }
    const postData = responseData(posted?.body); const created = postData?.batch;
    await journal({ event: 'QR_BATCH_RESPONSE', runId: RUN_ID, batchKind: spec.kind,
      status: posted?.status ?? null, batchId: Number(created?.id) || null });
    requireThat(posted?.status === 201 && posted?.body?.success === true && positiveId(created?.id),
      'RUN20_QR_POST_OUTCOME_UNCONFIRMED', `The ${spec.area} batch outcome is unconfirmed; do not retry.`);
    const batchId = Number(created.id);
    const expectedBatch = { batchId, notes: spec.payload.notes, actorId: creator.id, area, quantity: spec.quantity };
    assertBatchShape(created, expectedBatch);
    const detailResponse = await get('global', `/api/qr/batches/${batchId}`);
    const detail = responseData(detailResponse.body);
    assertBatchShape(detail, expectedBatch);
    requireThat(Number(detail?.available_quantity) === spec.quantity, 'RUN20_QR_BATCH_READBACK_INVALID',
      `The ${spec.area} batch does not show the expected available label count.`);
    const detailTokens = assertQrTokens(detail?.tokens?.map((token) => ({ ...token,
      id: token.qrCodeId, code: token.industrialCode })), { batchId, area, prefix: spec.prefix, quantity: spec.quantity });
    const availableRows = await readAvailableCodes(requestScoped);
    const listed = assertQrTokens(availableRows.filter((row) => Number(row?.batch_id) === batchId),
      { batchId, area, prefix: spec.prefix, quantity: spec.quantity });
    requireThat(canonicalJson(detailTokens) === canonicalJson(listed), 'RUN20_QR_CODE_READBACK_MISMATCH',
      `The ${spec.area} batch detail and independent warehouse listing differ.`);
    const refs = spec.kind === 'outputs' ? identity.refs.outputs : [identity.refs[spec.kind]];
    const bindings = Object.freeze(refs.map((fixtureQrRef, index) => Object.freeze({ fixtureQrRef,
      qrCodeId: listed[index].id, qrCode: listed[index].code })));
    batchResults[spec.kind] = Object.freeze({ batchId, batchCode: String(detail.batch_code), area: area.code,
      areaId: area.id, quantity: spec.quantity, namespace: `${identity.namespace}:${spec.namespaceSuffix}`,
      outputs: bindings });
    await journal({ event: 'QR_BATCH_READBACK_VERIFIED', runId: RUN_ID, batchKind: spec.kind,
      executionKey: identity.executionKey, planSha256: identity.planSha256, namespace: batchResults[spec.kind].namespace,
      batchId, batchCode: batchResults[spec.kind].batchCode, area: area.code, quantity: spec.quantity,
      actorId: creator.id, warehouseReaderId: warehouse.id, bindings });
  }
  requireThat(postCounts.size === 3 && [...postCounts.values()].every((count) => count === 1),
    'RUN20_QR_POST_COUNT_INVALID', 'The three exact QR batch routes were not each dispatched once.');
  return Object.freeze({ runId: RUN_ID, executionKey: identity.executionKey, planSha256: identity.planSha256,
    namespace: identity.namespace, testOnly: true, creatorUserId: creator.id, warehouseReaderId: warehouse.id,
    readSource: 'APPLICATION_AND_WAREHOUSE_READBACK', batches: Object.freeze(batchResults),
    sourceRoll: batchResults.sourceRoll.outputs[0], recipeWip: batchResults.recipeWip.outputs[0],
    outputs: batchResults.outputs.outputs });
}

function createApplicationTransport({ globalPage, warehousePage, allowedPayloads } = {}) {
  requireThat(globalPage && warehousePage && globalPage !== warehousePage && Array.isArray(allowedPayloads) &&
    allowedPayloads.length === 3, 'RUN20_QR_TRANSPORT_INVALID', 'Distinct authenticated pages and three exact batch payloads are required.');
  const dispatched = new Set();
  return async (actor, method, route, payload) => {
    const page = actor === 'global' ? globalPage : actor === 'warehouse' ? warehousePage : null;
    requireThat(page && new URL(page.url()).origin === UI_ORIGIN, 'RUN20_QR_ORIGIN_INVALID',
      'Authenticated pages must remain on the local TraceFlow QA origin.');
    if (method === 'GET') assertAllowedGet(actor, route);
    else {
      const matchIndex = allowedPayloads.findIndex((allowed) => canonicalJson(allowed) === canonicalJson(payload));
      requireThat(method === 'POST' && actor === 'global' && route === '/api/qr/batches' &&
        matchIndex >= 0 && !dispatched.has(matchIndex), 'RUN20_QR_HTTP_SCOPE_INVALID',
      'The browser transport permits only the three unique TEST_ONLY RUN-20 QR batch POSTs.');
      dispatched.add(matchIndex);
    }
    if (route === '/api/health/test-target') {
      const response = await page.request.get(`${API_ORIGIN}${route}`, { timeout: 15000 });
      return { status: response.status(), body: await response.json().catch(() => null) };
    }
    return page.evaluate(async ({ api, method: requestMethod, route: requestRoute, requestBody }) => {
      const { default: client } = await import('/src/api/axiosClient.js');
      try {
        const response = await client.request({ method: requestMethod, url: new URL(requestRoute, api).toString(),
          timeout: 15000, ...(requestBody === undefined ? {} : { data: requestBody }) });
        return { status: response.status, body: response.data };
      } catch (error) { return { status: error?.response?.status || null, body: error?.response?.data || null }; }
    }, { api: API_ORIGIN, method, route, requestBody: payload });
  };
}

async function createRun20QrBatches({ globalPage, warehousePage, globalActor, warehouseActor,
  plan, expectedInstanceId, journal } = {}) {
  const payloads = buildRun20QrBatchPayloads(plan, expectedInstanceId);
  const request = createApplicationTransport({ globalPage, warehousePage, allowedPayloads: payloads.map((spec) => spec.payload) });
  return performRun20QrBatches({ request, plan, expectedInstanceId, globalActor, warehouseActor, journal });
}

module.exports = { API_ORIGIN, UI_ORIGIN, RUN_ID, BATCH_SPECS, assertRun20Plan, buildRun20QrBatchPayloads,
  assertGlobalCreator, assertWarehouseReader, assertQrTokens, performRun20QrBatches,
  createApplicationTransport, createRun20QrBatches };
