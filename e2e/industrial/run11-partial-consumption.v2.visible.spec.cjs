'use strict';

// RUN11 is deliberately opt-in. Every mutation is initiated by a visible UI
// control. The API client below is GET-only; the sole SQL reader is READ ONLY.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { test, expect } = require('@playwright/test');
const { readField, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const extensionV2 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const run11 = require('./run11-partial-consumption.v2.cjs');
const visibleRunner = require('./run11-visible-runner.v2.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const { assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const { createIndustrialQrBatch, readExactBatchProof, validateQrJournal } = require('./industrial-qr-batch-api.v1.cjs');
const { previewIndustrialQr } = require('./industrial-qr-preview.v1.cjs');

const API = run11.API_ORIGIN;
const UI = run11.UI_ORIGIN;
const LOCAL = path.resolve(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'));
const LOCAL_CANONICAL = path.resolve(os.homedir(), 'AppData', 'Local');
const STORE = path.join(LOCAL, 'TraceFlow', 'qa-industrial');
const ACTOR_FILE = path.join(STORE, 'industrial-accounts.env');
const BINDING_FILE = path.join(STORE, visibleRunner.BINDINGS_FILE);
const ENABLED = process.env.TRACEFLOW_RUN_RUN11_VISIBLE === 'RUN11-500-250-250';
const REVIEWED = process.env.TRACEFLOW_RUN11_REVIEWED === '1';
const SERIALIZED = process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-11';
const EXECUTION_KEY = String(process.env.TRACEFLOW_RUN11_EXECUTION_KEY || '').trim().toUpperCase();
const UUID = /^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/;

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

// Only fixed phase names are logged. Never include credentials, tokens, request
// bodies, QR values, or page contents. A failed/unknown write is never retried.
async function phase(name, action, readTimeoutMs) {
  if (!/^[A-Z0-9_]+$/.test(name)) fail('RUN11_PHASE_INVALID', 'Invalid diagnostic phase.');
  const started = Date.now();
  const log = (status) => process.stderr.write(`[RUN11] ${name} ${status} ${Date.now() - started}ms\n`);
  let timer;
  log('BEGIN');
  try {
    const task = Promise.resolve().then(action);
    const result = readTimeoutMs ? await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`RUN11 read-only phase ${name} timed out.`), { code: 'RUN11_READ_PHASE_TIMEOUT' })), readTimeoutMs);
    })]) : await task;
    log('END');
    return result;
  } catch (error) {
    log('FAILED');
    throw error;
  } finally { if (timer) clearTimeout(timer); }
}

function secureText(file, root, label) {
  try {
    const realRoot = fs.realpathSync(root);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    const rel = path.relative(realRoot, realFile);
    if (!stat.isFile() || stat.isSymbolicLink() || !rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('outside protected store');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    fail('RUN11_PROTECTED_INPUT_UNAVAILABLE', `${label} is unavailable or not a regular file inside its protected local store.`);
  }
}

function normalized(value) { return String(value || '').trim().toUpperCase(); }

function responseValue(body) {
  let value = body;
  for (let i = 0; i < 4; i += 1) {
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'data')) value = value.data;
    else break;
  }
  return value;
}

function records(payload) {
  const value = responseValue(payload);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'lotes', 'tokens']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}

function loadActor(role, area) {
  const source = secureText(ACTOR_FILE, STORE, 'Protected TEST_ONLY industrial actors');
  const actors = source.split(/\n\s*\n/).filter((block) => block.trim()).map((block) => ({
    username: readField(block, 'username'),
    password: readField(block, 'password'),
    role: roleCode(readField(block, 'role')),
    area: areaCode(readField(block, 'area')),
  })).filter((row) => row.username && row.password && row.role === role && row.area === area &&
    (role === 'SUP_ALM' ? /^qa_/i : /^qa_release_/i).test(row.username));
  if (actors.length !== 1) fail('RUN11_ACTOR_AMBIGUOUS', `Protected TEST_ONLY actor ${role}/${area} is missing or ambiguous; no UI write was sent.`);
  return actors[0];
}

async function apiGet(page, route) {
  const url = new URL(route, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/')) fail('RUN11_GET_SCOPE_INVALID', 'RUN11 readback GET must remain on the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200) fail('RUN11_READBACK_HTTP_FAILED', `Authenticated readback GET ${url.pathname} returned HTTP ${result.status}.`);
  if (url.pathname.startsWith('/api/traceability/scan/')) {
    if (!result.body?.message || typeof result.body.message !== 'object') fail('RUN11_TRACE_RESPONSE_INVALID', 'Trace scan did not return its readback object.');
    return result.body.message;
  }
  return responseValue(result.body);
}

async function clickAndObserveUiWrite(page, { method, route, action, validatePayload }) {
  const expected = new URL(route, API);
  if (expected.origin !== API || !expected.pathname.startsWith('/api/')) fail('RUN11_UI_WRITE_SCOPE_INVALID', 'RUN11 UI write must target the authorized loopback API.');
  let gateError = null;
  let dispatches = 0;
  const pattern = `**${expected.pathname}`;
  const gate = async (intercepted) => {
    const request = intercepted.request();
    if (new URL(request.url()).origin !== API || request.method().toUpperCase() !== method.toUpperCase()) return intercepted.continue();
    try {
      dispatches += 1;
      if (dispatches !== 1) fail('RUN11_UI_WRITE_DUPLICATE', 'Duplicate visible write was blocked.');
      validatePayload?.(method.toUpperCase() === 'GET' ? null : request.postDataJSON());
      return intercepted.continue();
    } catch (error) { gateError = error; return intercepted.abort(); }
  };
  await page.route(pattern, gate);
  const observedPromise = page.waitForResponse((response) => {
    const request = response.request();
    const url = new URL(response.url());
    return url.origin === API && url.pathname === expected.pathname && request.method().toUpperCase() === method.toUpperCase();
  }, { timeout: 30000 });
  try {
    // Observe both promises even if the locator fails. Never retry an unknown write.
    const [response] = await Promise.all([observedPromise, Promise.resolve().then(action)]);
    const request = response.request();
    const payload = method.toUpperCase() === 'GET' ? null : request.postDataJSON();
    if (dispatches !== 1 || !response.ok()) {
      const errorBody = await response.json().catch(() => null);
      const message = String(errorBody?.error || '');
      const permission = message.match(/(?:permission denied for (?:table|sequence|column)|permiso denegado (?:a la tabla|a la secuencia|a la columna))\s+([a-z_][a-z0-9_]*)/i);
      fail('RUN11_UI_WRITE_REJECTED', `Visible UI action ${method} ${expected.pathname} returned HTTP ${response.status()}${permission ? ` (${permission[1]} permission)` : ''}.`);
    }
    return Object.freeze({ response, body: responseValue(await response.json().catch(() => null)),
      observation: Object.freeze({ method: request.method(), path: expected.pathname, origin: expected.origin, status: response.status(), payload }) });
  } catch (error) {
    if (gateError) throw gateError;
    throw error;
  } finally { await page.unroute(pattern, gate).catch(() => {}); }
}

async function login(page, account, role, area) {
  await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  try {
    await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
    // Password inputs have no implicit textbox role.
    await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  } catch { fail('RUN11_LOGIN_FORM_UNAVAILABLE', `Protected ${role} login fields were unavailable; credentials were not logged.`); }
  const responsePromise = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API && new URL(response.url()).pathname === '/api/auth/login', { timeout: 30000 });
  const [response] = await Promise.all([responsePromise, page.getByRole('button', { name: 'Ingresar al sistema' }).click()]);
  if (response.status() !== 200) fail('RUN11_LOGIN_FAILED', `Protected TEST_ONLY ${role} login failed with HTTP ${response.status()}; credentials were not exposed.`);
  const body = responseValue(await response.json().catch(() => null));
  const user = body?.user || body?.data?.user;
  const actualRole = roleCode(user?.role?.code || user?.role?.name || user?.role);
  const actualArea = areaCode(user?.area?.code || user?.role?.area?.code);
  if (!user || actualRole !== role || actualArea !== area) fail('RUN11_LOGIN_IDENTITY_MISMATCH', `Visible login did not confirm the required ${role}/${area} actor.`);
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

function verifyV2Chain(chain, expectedInstanceId) {
  if (chain?.chainVersion !== 2 || chain?.version !== 2 || chain.document?.status !== 'SEALED') {
    fail('RUN11_V2_SEAL_REQUIRED', 'RUN11 requires the reviewed and sealed fingerprint v2 extension chain.');
  }
  const document = chain.document;
  if (document.target?.database !== run11.TARGET_DATABASE || document.target?.host !== '127.0.0.1' || Number(document.target?.port) !== 5432 ||
      document.target?.marker !== run11.TARGET_MARKER || document.target?.instanceId !== expectedInstanceId) {
    fail('RUN11_V2_TARGET_MISMATCH', 'The sealed v2 extension belongs to a different industrial QA instance.');
  }
  const catalog = document.extensionEvidence?.fixtureCatalog;
  extensionV2.assertFixtureCatalog(catalog);
  const formulaA = (catalog.records?.formulas || []).find((row) => row.suffix === 'A');
  const firstIngredient = formulaA?.ingredients?.[0];
  const materials = (catalog.records?.materials || []).filter((row) => normalized(row.internal_code) === normalized(firstIngredient?.internal_code));
  const familyId = Number(document.extensionEvidence?.catalogScope?.references?.familyId);
  if (!formulaA || !firstIngredient || firstIngredient.unit !== 'KG' || materials.length !== 1 || !/^MP-/i.test(materials[0].internal_code || '') ||
      !Number.isSafeInteger(familyId) || familyId < 1) {
    fail('RUN11_V2_MATERIAL_CONTRACT_MISSING', 'The sealed v2 formula A must identify one exact MP-* KG material and its sealed family ID.');
  }
  return Object.freeze({ chain, catalog, sealedMaterial: materials[0], materialCode: materials[0].internal_code, familyId,
    extensionFileSha256: chain.fileSha256, target: Object.freeze({
      database: run11.TARGET_DATABASE, host: '127.0.0.1', port: 5432,
      runtime: 'traceflow_test_disposable_app', migrator: 'traceflow_test_disposable_migrator',
      marker: run11.TARGET_MARKER, instanceId: expectedInstanceId,
    }) });
}

function findExact(rows, predicate, code, message) {
  const found = (Array.isArray(rows) ? rows : []).filter(predicate);
  if (found.length !== 1) fail(code, message);
  return found[0];
}

async function verifyPreWriteCatalog(warehousePage, qrReadPage, fixture, stockPage, warehouseAreaId) {
  const [materialsPayload, locationsPayload, batchPayload, unitsPayload] = await Promise.all([
    apiGet(warehousePage, '/api/materials?pageSize=10000'),
    apiGet(warehousePage, '/api/locations?pageSize=10000'),
    apiGet(qrReadPage, '/api/qr/batches?limit=500'),
    apiGet(warehousePage, '/api/material-units?pageSize=10000'),
  ]);
  const materials = records(materialsPayload);
  const material = findExact(materials, (row) => normalized(row.internal_code) === normalized(fixture.materialCode),
    'RUN11_SEALED_MATERIAL_NOT_UNIQUE', 'The live catalog does not contain exactly one row for the sealed MP material code.');
  if (material.is_active !== true || Number(material.family_id ?? material.family?.id) !== fixture.familyId ||
      String(material.base_unit?.code || material.base_unit_code || '').toUpperCase() !== 'KG' ||
      !run11.matchesSealedTestOnlyMaterial(material, fixture.sealedMaterial, fixture.catalog.namespace)) {
    fail('RUN11_SEALED_MATERIAL_LIVE_MISMATCH', 'The live material must match the exact sealed code/family and TEST_ONLY provenance in KG.');
  }
  const materialId = Number(material.id);
  if (!Number.isSafeInteger(materialId) || materialId < 1) fail('RUN11_MATERIAL_ID_INVALID', 'The exact sealed material has no persisted positive ID.');
  const unit = run11.resolveRun11KgUnit(material, records(unitsPayload));
  const [lotesPayload, inventoryByMaterial] = await Promise.all([
    apiGet(stockPage, `/api/warehouse/inventory/${materialId}/lotes`),
    apiGet(stockPage, `/api/warehouse/inventory?material_id=${materialId}`),
  ]);
  const lots = records(lotesPayload);
  const inventoryRows = records(inventoryByMaterial);
  const activeLots = lots.filter((row) => row.is_active === true && Number(row.available_amount) > 0);
  const inventory = inventoryRows.find((row) => Number(row.material_id || row.material?.id) === materialId);
  const currentKg = Number(inventory?.available_quantity ?? inventory?.amount ?? 0);

  const location = findExact(records(locationsPayload), (row) => normalized(row.code) === 'TEST_ONLY_QA_RECEIVING' && row.is_active === true &&
    Number(row.area_id ?? row.area?.id) === Number(warehouseAreaId),
  'RUN11_TEST_LOCATION_UNAVAILABLE', 'The active TEST_ONLY receiving location in Almacén is unavailable; no receipt was started.');
  const qrBatches = records(batchPayload);
  const existingBatch = qrBatches.some((row) => String(row.notes || '').includes(fixture.namespace));
  return Object.freeze({ material: Object.freeze(material), materialId, lots: Object.freeze(lots), activeLots: Object.freeze(activeLots), inventoryKg: currentKg,
    location: Object.freeze(location), unit: Object.freeze(unit), existingBatch });
}

async function readBoundBatchAndQrs(batch, lots, namespace, warehouseUser) {
  if (!Number(batch?.id) || !String(batch?.notes || '').includes(namespace) || !String(batch.notes).includes('TEST_ONLY') ||
      !Array.isArray(lots) || lots.length !== 2 || !Number(warehouseUser?.id) || !Number(warehouseUser?.area?.id)) {
    fail('RUN11_QR_BATCH_READBACK_MISMATCH', 'The sealed RUN11 batch, actor and two lot identities are required.');
  }
  const proof = await readExactBatchProof({ notes: batch.notes, actorId: Number(warehouseUser.id),
    areaId: Number(warehouseUser.area.id), quantity: 2 });
  if (Number(proof.id) !== Number(batch.id) || normalized(proof.assigned_area?.code) !== 'ALMACEN') {
    fail('RUN11_QR_BATCH_READBACK_MISMATCH', 'The persisted batch differs from its sealed ALMACEN identity.');
  }
  const qrs = [];
  for (const lot of lots) {
    const code = String(lot.qrCode || '').trim();
    const matches = proof.codes.filter((qr) => normalized(qr.qr_code) === normalized(code));
    const qr = matches[0];
    if (!code || matches.length !== 1 || qrs.some((row) => normalized(row.code) === normalized(code)) ||
        Number(qr.batch_id) !== Number(batch.id) || qr.is_active !== true || normalized(qr.assigned_area?.code) !== 'ALMACEN' ||
        !['UNASSIGNED', 'ASSIGNED', 'ACTIVE'].includes(normalized(qr.status))) {
      fail('RUN11_QR_CODE_READBACK_MISMATCH', 'A sealed QR does not match its active ALMACEN batch.');
    }
    qrs.push(Object.freeze({ code, readback: qr }));
  }
  return Object.freeze({ batch: Object.freeze(proof), qrs: Object.freeze(qrs) });
}

async function readSelectedQr(batch, code, warehouseUser) {
  const proof = await readExactBatchProof({ notes: batch.notes, actorId: Number(warehouseUser.id),
    areaId: Number(warehouseUser.area.id), quantity: 2 });
  const matches = proof.codes.filter((qr) => normalized(qr.qr_code) === normalized(code) && Number(qr.batch_id) === Number(batch.id) &&
    qr.is_active === true && normalized(qr.assigned_area?.code) === 'ALMACEN' &&
    ['UNASSIGNED', 'ASSIGNED', 'ACTIVE'].includes(normalized(qr.status)));
  if (matches.length !== 1) fail('RUN11_QR_CODE_READBACK_MISMATCH', 'The selected QR is not the exact active ALMACEN batch identity.');
  return matches[0];
}

async function createQrBatchForFixture(warehousePage, processPage, fixture) {
  const result = await createIndustrialQrBatch({ warehousePage, processPage, runId: 'RUN-11',
    area: 'ALMACEN', quantity: 2, namespace: fixture.namespace, label: 'receipt QRs',
    // The shared helper writes a protected, fsynced journal before dispatch and on readback.
    journal: async () => {} });
  return Object.freeze({ batch: result.batch, qrs: Object.freeze(result.tokens.map((token) =>
    Object.freeze({ id: token.id, code: token.code }))) });
}

// Resume only the exact two already persisted receipts. No receipt or QR is
// submitted again; an incomplete or ambiguous namespace fails closed.
async function recoverReceipts(page, processPage, area, prewrite, fixture, warehouseUser) {
  const input = { runId: 'RUN-11', namespace: fixture.namespace, area: 'ALMACEN', quantity: 2, label: 'receipt QRs' };
  const key = crypto.createHash('sha256').update(`${input.runId}\n${input.namespace}\n${input.label}`).digest('hex').slice(0, 24);
  const journal = secureText(path.join(STORE, `run-11-qr-api.${key}.journal.jsonl`), STORE, 'RUN11 QR journal');
  const readback = validateQrJournal(journal.trim().split(/\r?\n/).map((line) => JSON.parse(line)), input);
  if (!readback) fail('RUN11_RECOVERY_PROOF_MISSING', 'The journal does not prove both QR identities.');
  const proof = await readExactBatchProof({ notes: journal.trim().split(/\r?\n/).map((line) => JSON.parse(line))[0].payload.notes,
    actorId: Number(warehouseUser.id), areaId: Number(warehouseUser.area.id), quantity: 2 });
  if (Number(proof.id) !== Number(readback.batchId) || proof.assigned_area?.code !== 'ALMACEN' ||
      proof.codes.some((qr) => !readback.codes.includes(qr.qr_code) || !qr.is_active || qr.assigned_area?.code !== 'ALMACEN') ||
      prewrite.activeLots.length !== 2 || prewrite.inventoryKg !== 500) {
    fail('RUN11_RECOVERY_PROOF_MISMATCH', 'The sealed batch and two live receipts do not match.');
  }
  const lots = prewrite.activeLots;
  for (let slot = 1; slot <= 2; slot += 1) {
    const lot = findExact(lots, (row) => String(row.folio || '') === `${fixture.namespace}-TEST_ONLY-RECEIPT-0${slot}`,
      'RUN11_RECOVERY_LOT_MISSING', 'A sealed receipt is missing or duplicated.');
    if (Number(lot.material_id) !== Number(prewrite.materialId) || Number(lot.available_amount) !== 250 ||
        !proof.codes.some((qr) => qr.qr_code === lot.qr_code?.qr_code)) {
      fail('RUN11_RECOVERY_LOT_MISMATCH', 'A live receipt differs from the exact 250 KG contract.');
    }
  }
  const orders = records(await apiGet(page, '/api/warehouse/consumption-orders'))
    .filter((row) => String(row.notes || '').includes(fixture.namespace));
  let order = null;
  if (orders.length) {
    const actor = await apiGet(processPage, '/api/auth/me');
    if (orders.length !== 1 || String(orders[0].notes || '') !== `${fixture.namespace}; TEST_ONLY RUN11 INITIAL ODC 500 KG PARTIAL CONSUMPTION` ||
        !orders[0].uuid) fail('RUN11_RECOVERY_ORDER_MISMATCH', 'An unexpected RUN11 order prevents resumption.');
    order = await liveOrder(processPage, orders[0].uuid);
    if (order.status !== 'PENDIENTE' || Number(order.requesting_area_id) !== Number(area.id) ||
        Number(order.requested_by) !== Number(actor.id) || !Array.isArray(order.items) || order.items.length !== 2 ||
        order.items.some((item) => Number(item.fulfilled_quantity || 0) !== 0)) {
      fail('RUN11_RECOVERY_ORDER_MISMATCH', 'The existing order is not the exact pending TEST_ONLY order.');
    }
  }
  return Object.freeze({ batch: proof, order, qrs: proof.codes.map((qr) => Object.freeze({ id: qr.id, code: qr.qr_code })) });
}

async function receiveLotThroughUi(page, fixture, batch, token, location, slot) {
  const qr = token.code;
  const encoded = await previewIndustrialQr({ page, runId: 'RUN-11', namespace: fixture.namespace, batch, token });
  await page.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(encoded)}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await expect(page.getByText(qr, { exact: true })).toBeVisible();
  await page.getByText('Buscar por código o nombre...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').fill(fixture.material.internal_code);
  await page.getByText(`${fixture.material.internal_code} - ${fixture.material.name}`, { exact: false }).last().click();
  await page.getByPlaceholder('Ej. FAC-2023-001').fill(`${fixture.namespace}-TEST_ONLY-RECEIPT-0${slot}`);
  await page.getByText('Seleccionar localidad...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await page.getByText(`${location.code} - ${location.name}`, { exact: true }).click();
  await page.getByPlaceholder('Ej. 1000').fill('250');
  await page.getByPlaceholder('Ej. 25').fill('250');
  await page.getByPlaceholder('Ej. 12.50').fill('0');
  await page.getByPlaceholder('Ej. Empaque dañado').fill(`${fixture.namespace}; TEST_ONLY RUN11 zero-cost receipt ${slot}`);
  const receipt = await clickAndObserveUiWrite(page, { method: 'POST', route: '/api/reception',
    action: () => page.getByRole('button', { name: 'Guardar Material' }).click(),
    validatePayload: (payload) => {
      if (String(payload?.qr_code_value || '').toUpperCase() !== qr.toUpperCase() || Number(payload?.material_id) !== Number(fixture.material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(fixture.material.base_unit_id ?? fixture.material.base_unit?.id) ||
          Number(payload?.quantity) !== 250 || Number(payload?.presentation_quantity) !== 250 ||
          Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== `${fixture.namespace}-TEST_ONLY-RECEIPT-0${slot}` ||
          !String(payload?.notes || '').includes(fixture.namespace)) {
        fail('RUN11_RECEIPT_REQUEST_MISMATCH', 'Visible receipt did not submit the exact sealed material, 250 KG, existing A1 location, and zero-cost TEST_ONLY folio.');
      }
    } });
  await expect(page.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  return receipt;
}

async function createOrderThroughUi(page, fixture, area, quantityKg, operationNote) {
  await page.goto(`${UI}/warehouse/orders`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^Nueva Orden/ }).click();
  await expect(page.getByRole('heading', { name: 'Nueva Orden de Consumo' })).toBeVisible();
  const search = page.getByPlaceholder('Buscar por nombre o código...');
  await search.fill(fixture.material.internal_code);
  await page.getByText(fixture.material.internal_code, { exact: true }).last().click();
  const materialCode = page.getByText(fixture.material.internal_code, { exact: true }).last();
  const card = materialCode.locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]');
  await card.locator('input[type="number"]').fill(String(quantityKg));
  await page.getByPlaceholder(/Especifica el motivo, máquina(?:, proceso)?,? o justificación del consumo/).fill(`${fixture.namespace}; TEST_ONLY ${operationNote}`);
  const result = await clickAndObserveUiWrite(page, { method: 'POST', route: '/api/warehouse/consumption-orders',
    action: () => page.getByRole('button', { name: /^Generar Orden/ }).click(),
    validatePayload: (payload) => {
      const item = payload?.items?.length === 1 ? payload.items[0] : null;
      if (Number(payload?.requesting_area_id) !== Number(area.id) || !String(payload?.notes || '').includes(fixture.namespace) ||
          Number(item?.material_id) !== Number(fixture.material.id) || Number(item?.quantity) !== Number(quantityKg)) {
        fail('RUN11_ODC_REQUEST_MISMATCH', `Visible ODC creation did not request exactly ${quantityKg} KG of the sealed material for the actor’s own EXTRUSION area.`);
      }
    } });
  const order = result.body;
  if (!order?.uuid || !order?.order_number) fail('RUN11_ODC_RESPONSE_MISSING', 'Visible ODC creation did not return its persisted UUID and folio.');
  return { order, observation: result.observation };
}

async function liveOrder(page, uuid) {
  const order = await apiGet(page, `/api/warehouse/consumption-orders/${encodeURIComponent(uuid)}`);
  if (String(order?.uuid || '') !== String(uuid)) fail('RUN11_ODC_READBACK_MISSING', 'Application GET did not return the created RUN11 ODC.');
  return order;
}

async function liveFixtureReadback(page, binding, stockPage, tracePage) {
  const [order, lotsPayload, inventoryPayload, traceabilityResults] = await Promise.all([
    liveOrder(page, binding.fixture.order.uuid),
    apiGet(stockPage, `/api/warehouse/inventory/${binding.fixture.material.id}/lotes`),
    apiGet(stockPage, `/api/warehouse/inventory?material_id=${binding.fixture.material.id}`),
    Promise.all(binding.fixture.lots.map((lot) => apiGet(tracePage, `/api/traceability/scan/${encodeURIComponent(lot.qrCode)}`))),
  ]);
  const lots = records(lotsPayload).filter((row) => binding.fixture.lots.some((expected) => Number(row.id) === Number(expected.id)));
  if (lots.length !== 2) fail('RUN11_LOT_READBACK_MISSING', 'Application GET no longer returns both exact RUN11 receipt lots.');
  const inventoryRows = records(inventoryPayload);
  const inventory = inventoryRows.find((row) => Number(row.material_id || row.material?.id) === Number(binding.fixture.material.id)) ||
    { material_id: Number(binding.fixture.material.id), available_quantity: 0 };
  return Object.freeze({ order, lots, inventory, traceability: JSON.stringify(traceabilityResults) });
}

async function findFollowupOrder(page, namespace) {
  const payload = await apiGet(page, '/api/warehouse/consumption-orders');
  const marker = `${namespace}; TEST_ONLY RUN11 FOLLOWUP OPERATION 2`;
  const matching = records(payload).filter((row) => String(row.notes || '') === marker);
  if (matching.length > 1) fail('RUN11_FOLLOWUP_ORDER_DUPLICATE', 'More than one follow-up ODC exists for the exact TEST_ONLY namespace.');
  if (!matching.length) return null;
  if (!matching[0].uuid) fail('RUN11_FOLLOWUP_ORDER_UUID_MISSING', 'Existing follow-up ODC has no UUID; no second operation will be created.');
  return liveOrder(page, matching[0].uuid);
}

async function inspectFreshNamespace(page, qrReadPage, fixture, stockPage) {
  const [batchPayload, materialLotsPayload, ordersPayload] = await Promise.all([
    apiGet(qrReadPage, '/api/qr/batches?limit=500'),
    apiGet(stockPage, `/api/warehouse/inventory/${fixture.material.id}/lotes`),
    apiGet(page, '/api/warehouse/consumption-orders'),
  ]);
  const batches = records(batchPayload).filter((row) => String(row.notes || '').includes(fixture.namespace));
  const lots = records(materialLotsPayload).filter((row) => String(row.folio || '').includes(fixture.namespace));
  const orders = records(ordersPayload).filter((row) => String(row.notes || '').includes(fixture.namespace));
  if (batches.length || lots.length || orders.length) {
    fail('RUN11_NAMESPACE_ALREADY_USED', 'The requested RUN11 namespace has existing partial application records and no immutable binding; no duplicate setup was attempted.');
  }
}

async function enterOrderDetails(page, orderNumber, areaId) {
  await page.goto(`${UI}/warehouse/orders?area_id=${encodeURIComponent(areaId)}&area_name=Extrusion`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Buscar por folio, solicitante, área o estado...').fill(orderNumber);
  await page.getByRole('button', { name: /Ver Detalles de la Orden|Detalles/ }).last().click();
  await expect(page.getByRole('heading', { name: orderNumber, exact: true })).toBeVisible();
}

test.describe.serial('RUN-11 · UI real · 500 = 250 + 250 · TEST_ONLY', () => {
  test('create two receipts, fulfill the 500 KG ODC partially, then consume its remaining stock from a separate compatible ODC', async ({ page, browser }) => {
    test.setTimeout(360000);
    if (!ENABLED) test.skip(true, 'RUN-11 visible writes require explicit coordinator review and a serialized lease.');
    if (!REVIEWED || !SERIALIZED) fail('RUN11_ORCHESTRATOR_GATE_REQUIRED', 'Root must review this runner and serialize RUN-11 before the first write.');
    if (!UUID.test(EXECUTION_KEY)) fail('RUN11_EXECUTION_KEY_REQUIRED', 'RUN-11 requires one orchestrator-supplied UUID so a retry cannot silently create a second namespace.');
    if (process.platform === 'win32' && LOCAL.toLowerCase() !== LOCAL_CANONICAL.toLowerCase()) {
      fail('RUN11_PROTECTED_STORE_ROOT_MISMATCH', 'LOCALAPPDATA must point to the user local protected store, not the sandbox runtime directory.');
    }
    if (new URL(API).origin !== API || new URL(UI).origin !== UI) fail('RUN11_ORIGIN_INVALID', 'RUN-11 is pinned to the approved local UI and API origins.');

    await phase('INITIAL_READ_ONLY_GATE', () => industrialGlobalSetup(), 60000);
    const expectedInstanceId = readIndustrialExpectedInstanceId(LOCAL);
    const targetResponse = await phase('TARGET_IDENTITY', () => page.request.get(`${API}/api/health/test-target`, { timeout: 15000 }), 20000);
    assertIndustrialTargetResponse(targetResponse.status(), await targetResponse.json().catch(() => null), expectedInstanceId);
    const chain = await phase('SEALED_CHAIN', () => extensionV2.readAndVerifyExtensionChain({ localDataDir: LOCAL, expectedInstanceId }));
    const fixtureBase = verifyV2Chain(chain, expectedInstanceId);
    const namespace = run11.fixtureNamespace(EXECUTION_KEY);
    let fixture = Object.freeze({ ...fixtureBase, namespace });

    const warehouseActor = visibleRunner.loadWarehouseAdminCredentials(STORE);
    const processActor = loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const stockActor = loadActor('SUP_ALM', 'ALMACEN');
    const warehouseContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const processContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const stockContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    try {
      const warehousePage = await warehouseContext.newPage();
      const processPage = await processContext.newPage();
      const stockPage = await stockContext.newPage();
      for (const currentPage of [warehousePage, processPage, stockPage]) {
        currentPage.setDefaultTimeout(15000);
        currentPage.setDefaultNavigationTimeout(20000);
      }
      const warehouseUser = await phase('LOGIN_WAREHOUSE', () => login(warehousePage, warehouseActor, 'ADMIN_ALM', 'ALMACEN'));
      await phase('LOGIN_PROCESS', () => login(processPage, processActor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION'));
      await phase('LOGIN_STOCK_OBSERVER', () => login(stockPage, stockActor, 'SUP_ALM', 'ALMACEN'));
      await phase('VERIFY_QR_ACTOR', async () => assertWarehouseIndustrialQrActor(await apiGet(warehousePage, '/api/auth/me')));
      const stockAuthorization = await phase('VERIFY_STOCK_PERMISSION', async () => validateWarehouseObserverIdentity(200, await apiGet(stockPage, '/api/auth/me'), Number(warehouseUser.area?.id)));
      if (!stockAuthorization.valid) fail('RUN11_STOCK_OBSERVER_UNAUTHORIZED', 'SUP_ALM did not prove the required live inventory and lot read permissions; no write was attempted.');
      const qrReadActor = await phase('VERIFY_QR_PERMISSION', async () => visibleRunner.assertEffectiveQrReadActor(await apiGet(processPage, '/api/auth/me')));

      const materialsPayload = await phase('READ_MATERIAL_CATALOG', () => apiGet(warehousePage, '/api/materials?pageSize=10000'));
      const material = findExact(records(materialsPayload), (row) => normalized(row.internal_code) === normalized(fixture.materialCode),
        'RUN11_SEALED_MATERIAL_NOT_UNIQUE', 'The live catalog does not contain exactly one row for the sealed MP material code.');
      const prewrite = await phase('VERIFY_CATALOG_STOCK', () => verifyPreWriteCatalog(warehousePage, processPage, fixture, stockPage, warehouseUser.area?.id));
      fixture = Object.freeze({ ...fixture, material: prewrite.material, materialId: prewrite.materialId });
      const areaPayload = await phase('READ_PROCESS_AREA', () => apiGet(processPage, '/api/areas'));
      const extrusionArea = findExact(records(areaPayload), (row) => normalized(row.code) === 'EXTRUSION' && row.is_active === true,
        'RUN11_PROCESS_AREA_MISSING', 'The process actor has no unique active EXTRUSION area reference.');
      // An existing immutable artifact is the only supported resume point.
      // Partial unsealed namespaces fail closed above; no write is repeated.
      let artifact;
      if (fs.existsSync(BINDING_FILE)) {
        artifact = visibleRunner.readRun11Bindings(STORE, expectedInstanceId, fixture.extensionFileSha256);
        if (artifact.document.fixture.executionKey !== EXECUTION_KEY) fail('RUN11_BINDING_KEY_MISMATCH', 'Existing write-once RUN11 bindings belong to another execution UUID.');
      } else {
        const recovering = prewrite.activeLots.length > 0 || prewrite.inventoryKg !== 0;
        let qrData;
        if (recovering) {
          qrData = await phase('VERIFY_PERSISTED_RECEIPTS', () => recoverReceipts(warehousePage, processPage, extrusionArea, prewrite, fixture, warehouseUser));
        } else {
          await phase('VERIFY_FRESH_NAMESPACE', () => inspectFreshNamespace(warehousePage, processPage, { ...fixture, material: prewrite.material, materialId: prewrite.materialId }, stockPage));
          qrData = await phase('CREATE_AND_VERIFY_QR_BATCH', () => createQrBatchForFixture(warehousePage, processPage, fixture));
        }
        const beforeLots = records(await apiGet(stockPage, `/api/warehouse/inventory/${prewrite.materialId}/lotes`));
        if (!recovering && beforeLots.some((row) => row.is_active === true && Number(row.available_amount) > 0)) {
          fail('RUN11_STOCK_CHANGED_BEFORE_RECEIPT', 'Stock changed after the preflight and before the first receipt; no receipt was submitted.');
        }
        for (let slot = 1; !recovering && slot <= 2; slot += 1) {
          await phase(`UI_RECEIVE_LOT_${slot}`, () => receiveLotThroughUi(warehousePage, { ...fixture, material: prewrite.material }, qrData.batch, qrData.qrs[slot - 1], prewrite.location, slot));
          const lotPayload = await apiGet(stockPage, `/api/warehouse/inventory/${prewrite.materialId}/lotes`);
          const lot = findExact(records(lotPayload), (row) => String(row.folio || '') === `${namespace}-TEST_ONLY-RECEIPT-0${slot}` &&
            String(row.qr_code?.qr_code || '').toUpperCase() === qrData.qrs[slot - 1].code.toUpperCase(),
          'RUN11_RECEIPT_LOT_READBACK_MISSING', `Application readback did not confirm the exact 250 KG TEST_ONLY receipt lot ${slot}.`);
          if (Number(lot.available_amount) !== 250 || Number(lot.material_id) !== prewrite.materialId || lot.is_active !== true) {
            fail('RUN11_RECEIPT_LOT_READBACK_MISMATCH', `Persisted RUN11 receipt lot ${slot} differs from the exact material, QR and 250 KG contract.`);
          }
        }
        const exactLots = records(await apiGet(stockPage, `/api/warehouse/inventory/${prewrite.materialId}/lotes`))
          .filter((row) => String(row.folio || '').startsWith(namespace));
        if (exactLots.length !== 2 || exactLots.reduce((sum, lot) => sum + Number(lot.available_amount), 0) !== 500) {
          fail('RUN11_RECEIPT_BALANCE_MISMATCH', 'Two distinct 250 KG receipt readbacks totaling 500 KG are required before the ODC.');
        }
        const order = qrData.order || await phase('UI_CREATE_INITIAL_ORDER', async () => {
          const created = await createOrderThroughUi(processPage, { ...fixture, material: prewrite.material }, extrusionArea,
            500, 'RUN11 INITIAL ODC 500 KG PARTIAL CONSUMPTION');
          return liveOrder(processPage, created.order.uuid);
        });
        const verified = run11.assertRun11FixtureBindings({ extension: fixture.chain.document,
          extensionFileSha256: fixture.extensionFileSha256, expectedInstanceId, material: prewrite.material,
          qrBatch: qrData.batch, lots: exactLots, order });
        const bindingDocument = visibleRunner.createRun11BindingDocument({ target: fixture.target, extension: fixture.chain.document,
          extensionFileSha256: fixture.extensionFileSha256, executionKey: EXECUTION_KEY, namespace,
          material: prewrite.material, qrBatch: qrData.batch, lots: exactLots, order });
        visibleRunner.writeRun11BindingsOnce(STORE, bindingDocument, path.resolve(__dirname, '../..'));
        artifact = visibleRunner.readRun11Bindings(STORE, expectedInstanceId, fixture.extensionFileSha256);
        assert.equal(artifact.document.fixture.order.uuid, verified.orderUuid);
      }

      const binding = artifact.document;
      const liveBatch = await readBoundBatchAndQrs(binding.fixture.qrBatch, binding.fixture.lots, namespace, warehouseUser);
      const persistedOrderBefore = await liveOrder(warehousePage, binding.fixture.order.uuid);
      const persistedLotsBefore = records(await apiGet(stockPage, `/api/warehouse/inventory/${binding.fixture.material.id}/lotes`));
      const boundLots = persistedLotsBefore.filter((row) => binding.fixture.lots.some((expected) => Number(row.id) === Number(expected.id)));
      const sealedLiveBinding = run11.assertRun11FixtureBindings({ extension: fixture.chain.document,
        extensionFileSha256: fixture.extensionFileSha256, expectedInstanceId,
        material: prewrite.material, qrBatch: liveBatch.batch, lots: boundLots, order: persistedOrderBefore, allowPreparing: true, allowPartial: true });
      if (Number(binding.fixture.material.id) !== Number(prewrite.materialId) ||
          normalized(binding.fixture.material.internalCode) !== normalized(fixture.materialCode) ||
          Number(binding.fixture.material.familyId) !== Number(fixture.familyId) ||
          Number(sealedLiveBinding.orderId) !== Number(binding.fixture.order.id) ||
          binding.fixture.lots.length !== 2 || binding.fixture.lots.some((expected) =>
            !boundLots.some((actual) => Number(actual.id) === Number(expected.id) &&
              String(actual.qr_code?.qr_code || '').toUpperCase() === String(expected.qrCode).toUpperCase() &&
              [0, Number(expected.availableKg)].includes(Number(actual.available_amount)))) ||
          liveBatch.qrs.some((row) => !binding.fixture.lots.some((lot) => String(lot.qrCode).toUpperCase() === row.code.toUpperCase()))) {
        fail('RUN11_BINDING_LIVE_READBACK_MISMATCH', 'The immutable binding must match the exact sealed material, batch QRs, pending ODC and two live 250 KG lots.');
      }
      const orderLinesById = new Map((persistedOrderBefore.items || []).map((row) => [Number(row.id), row]));
      const lotsById = new Map(persistedLotsBefore.map((row) => [Number(row.id), row]));
      for (const line of binding.fixture.order.items) {
        const actualLine = orderLinesById.get(Number(line.id));
        const actualLot = lotsById.get(Number(line.lotId));
        if (!actualLine || !actualLot || Number(actualLot.material_id) !== Number(binding.fixture.material.id) ||
            Number(actualLine.lote_id) !== Number(actualLot.id) || Number(actualLine.requested_quantity) !== 250 ||
            Number(actualLot.available_amount) < 0 || !String(actualLot.folio || '').includes(namespace)) {
          fail('RUN11_BINDING_LIVE_READBACK_MISMATCH', 'Write-once RUN11 bindings do not match current application ODC/lot readbacks.');
        }
      }
      if (liveBatch.qrs.length !== 2) fail('RUN11_QR_BINDING_MISMATCH', 'Existing bindings no longer match the exact two QR codes in the sealed batch.');
      const initialState = await liveFixtureReadback(warehousePage, binding, stockPage, processPage);
      const firstOrderLines = binding.fixture.order.items.slice().sort((a, b) => Number(a.id) - Number(b.id));
      const resumedPartial = Number(initialState.order.items.find((row) => Number(row.id) === Number(firstOrderLines[0].id))?.fulfilled_quantity) === 250;
      if (!['PENDIENTE', 'PREPARANDO'].includes(initialState.order.status) ||
          (initialState.order.status === 'PREPARANDO' && Number(initialState.order.resolved_by) !== Number(warehouseUser.id)) ||
          Number(initialState.inventory.available_quantity ?? initialState.inventory.amount) !== (resumedPartial ? 250 : 500)) {
        fail('RUN11_PRE_SCAN_STATE_MISMATCH', 'No resumable movement evidence is available: the initial 500 KG ODC must be pending and stock must be 500 KG.');
      }
      const firstLot = binding.fixture.lots.find((lot) => Number(lot.id) === Number(firstOrderLines[0]?.lotId));
      const remainingLotId = Number(firstOrderLines[1]?.lotId);
      const remainingLot = binding.fixture.lots.find((lot) => Number(lot.id) === remainingLotId);
      if (!firstLot || !remainingLot || firstOrderLines.length !== 2 ||
          Number(firstOrderLines[0].requestedKg) !== 250 || Number(firstOrderLines[1].requestedKg) !== 250) {
        fail('RUN11_INITIAL_ODC_PLAN_MISMATCH', 'The initial 500 KG ODC must be assigned to two 250 KG FIFO lines before operation one.');
      }
      const existingFollowup = await findFollowupOrder(processPage, namespace);
      if (existingFollowup && (!resumedPartial || !['PENDIENTE', 'PREPARANDO'].includes(existingFollowup.status) ||
          (existingFollowup.status === 'PREPARANDO' && Number(existingFollowup.resolved_by) !== Number(warehouseUser.id)))) {
        fail('RUN11_FOLLOWUP_ORDER_ALREADY_EXISTS', 'The existing follow-up does not match the resumable partial operation.');
      }
      const initialMovementReader = await visibleRunner.openRun11MovementReader({ localDataDir: LOCAL,
        orderIds: [binding.fixture.order.id], orderItemIds: firstOrderLines.map((row) => Number(row.id)) });
      try {
        const movements = await initialMovementReader.snapshot();
        if (movements.length !== (resumedPartial ? 1 : 0) || (resumedPartial &&
            (Number(movements[0].consumption_order_item_id) !== Number(firstOrderLines[0].id) ||
             movements[0].type !== 'CONSUMPTION' || Number(movements[0].quantity_change) !== -250))) {
          fail('RUN11_MOVEMENTS_ALREADY_EXIST', 'Persisted movements do not match the resumable operation.');
        }
      } finally { await initialMovementReader.close(); }

      if (!resumedPartial) await phase('OPEN_INITIAL_ORDER', () => enterOrderDetails(warehousePage, binding.fixture.order.orderNumber, extrusionArea.id));
      if (initialState.order.status === 'PENDIENTE') await phase('UI_START_INITIAL_ORDER', () => clickAndObserveUiWrite(warehousePage, {
        method: 'PUT', route: `/api/warehouse/consumption-orders/${encodeURIComponent(binding.fixture.order.uuid)}/status`,
        action: () => warehousePage.getByRole('button', { name: 'Iniciar Preparación' }).click(),
        validatePayload: (payload) => { if (payload?.status !== 'PREPARANDO') fail('RUN11_STATUS_REQUEST_MISMATCH', 'Visible initial ODC action did not request PREPARANDO.'); },
      }));
      if (!resumedPartial) {
      const firstQrReadback = await readSelectedQr(liveBatch.batch, firstLot.qrCode, warehouseUser);
      const scanFirst = run11.createVisibleScanAction({ qrCode: firstLot.qrCode, namespace,
        qrBatch: liveBatch.batch, qrReadback: firstQrReadback?.qr || firstQrReadback });
      await phase('UI_SCAN_FIRST_LOT', () => clickAndObserveUiWrite(warehousePage, {
        method: 'POST', route: `/api/warehouse/consumption-orders/${encodeURIComponent(binding.fixture.order.uuid)}/scan-item`,
        action: () => scanFirst(warehousePage),
        validatePayload: (payload) => { if (String(payload?.qr_code || '').toUpperCase() !== firstLot.qrCode.toUpperCase()) fail('RUN11_SCAN_REQUEST_MISMATCH', 'Visible operation one did not scan its exact first FIFO lot QR.'); },
      }));
      }
      const stateAfterFirstScan = await liveFixtureReadback(warehousePage, binding, stockPage, processPage);
      if (stateAfterFirstScan.order.status !== 'PREPARANDO' ||
          Number(stateAfterFirstScan.order.items.find((row) => Number(row.id) === Number(firstOrderLines[0].id))?.fulfilled_quantity) !== 250 ||
          Number(stateAfterFirstScan.order.items.find((row) => Number(row.id) === Number(firstOrderLines[1].id))?.fulfilled_quantity || 0) !== 0 ||
          Number(stateAfterFirstScan.inventory.available_quantity ?? stateAfterFirstScan.inventory.amount) !== 250 ||
          Number(stateAfterFirstScan.lots.find((row) => Number(row.id) === Number(remainingLot.id))?.available_amount) !== 250) {
        fail('RUN11_FIRST_OPERATION_READBACK_MISMATCH', 'Operation one must preserve the initial 500 KG ODC as PREPARANDO with 250 KG fulfilled, 250 pending and 250 KG still active.');
      }
      const immutableFirstSnapshot = JSON.stringify({ order: stateAfterFirstScan.order, lots: stateAfterFirstScan.lots,
        inventory: stateAfterFirstScan.inventory, traceability: stateAfterFirstScan.traceability });

      const followupOrder = existingFollowup || await phase('UI_CREATE_FOLLOWUP_ORDER', async () => {
        const created = await createOrderThroughUi(processPage, { ...fixture, material: prewrite.material }, extrusionArea,
          250, 'RUN11 FOLLOWUP OPERATION 2');
        return liveOrder(processPage, created.order.uuid);
      });
      const followupLine = (followupOrder.items || []).length === 1 ? followupOrder.items[0] : null;
      if (!followupLine || Number(followupLine.requested_quantity) !== 250 || Number(followupLine.lote_id) !== remainingLotId ||
          Number(followupLine.fulfilled_quantity || 0) !== 0 || Number(followupOrder.requesting_area_id) !== Number(extrusionArea.id) ||
          !String(followupOrder.notes || '').includes('RUN11 FOLLOWUP OPERATION 2')) {
        fail('RUN11_FOLLOWUP_ODC_PLAN_MISMATCH', 'The separate compatible 250 KG ODC must select only the exact remaining FIFO lot and carry the RUN11 follow-up namespace.');
      }
      const firstOrderBinding = {
        orderId: binding.fixture.order.id,
        lotLines: firstOrderLines.map((row) => ({ orderItemId: row.id, lotId: row.lotId,
          qrCode: binding.fixture.lots.find((lot) => Number(lot.id) === Number(row.lotId))?.qrCode, quantityKg: row.requestedKg })),
      };
      const movementReader = await visibleRunner.openRun11MovementReader({ localDataDir: LOCAL,
        orderIds: [binding.fixture.order.id, followupOrder.id],
        orderItemIds: [Number(firstOrderLines[0].id), Number(followupLine.id)] });
      try {
        const movementSnapshotAfterFirst = await movementReader.snapshot();
        const firstState = run11.assertRun11FirstPartial({ binding: firstOrderBinding,
          order: stateAfterFirstScan.order, lots: stateAfterFirstScan.lots, inventory: stateAfterFirstScan.inventory,
          movements: movementSnapshotAfterFirst, traceability: stateAfterFirstScan.traceability });
        if (movementSnapshotAfterFirst.length !== 1 || Number(movementSnapshotAfterFirst[0].consumption_order_id) !== Number(binding.fixture.order.id)) {
          fail('RUN11_FIRST_MOVEMENT_NOT_UNIQUE', 'Before the follow-up scan, read-only evidence must show exactly one persisted debit from operation one.');
        }
        if (followupOrder.status === 'PENDIENTE') {
        await phase('OPEN_FOLLOWUP_ORDER', () => enterOrderDetails(warehousePage, followupOrder.order_number, extrusionArea.id));
        await phase('UI_START_FOLLOWUP_ORDER', () => clickAndObserveUiWrite(warehousePage, {
          method: 'PUT', route: `/api/warehouse/consumption-orders/${encodeURIComponent(followupOrder.uuid)}/status`,
          action: () => warehousePage.getByRole('button', { name: 'Iniciar Preparación' }).click(),
          validatePayload: (payload) => { if (payload?.status !== 'PREPARANDO') fail('RUN11_FOLLOWUP_STATUS_MISMATCH', 'Visible follow-up ODC action did not request PREPARANDO.'); },
        }));
        }
        await enterOrderDetails(warehousePage, followupOrder.order_number, extrusionArea.id);
        const secondQrResponse = await readSelectedQr(liveBatch.batch, remainingLot.qrCode, warehouseUser);
        const scanSecond = run11.createVisibleScanAction({ qrCode: remainingLot.qrCode, namespace,
          qrBatch: liveBatch.batch, qrReadback: secondQrResponse?.qr || secondQrResponse });
        await phase('UI_SCAN_SECOND_LOT', () => clickAndObserveUiWrite(warehousePage, {
          method: 'POST', route: `/api/warehouse/consumption-orders/${encodeURIComponent(followupOrder.uuid)}/scan-item`,
          action: () => scanSecond(warehousePage),
          validatePayload: (payload) => { if (String(payload?.qr_code || '').toUpperCase() !== remainingLot.qrCode.toUpperCase()) fail('RUN11_FOLLOWUP_SCAN_MISMATCH', 'The visible second operation did not scan the remaining lot QR.'); },
        }));
        const [finalFirstOrder, finalFollowupOrder, finalLotsPayload, finalInventoryPayload, finalTrace, finalMovements] = await Promise.all([
          liveOrder(warehousePage, binding.fixture.order.uuid), liveOrder(warehousePage, followupOrder.uuid),
          apiGet(stockPage, `/api/warehouse/inventory/${binding.fixture.material.id}/lotes`),
          apiGet(stockPage, `/api/warehouse/inventory?material_id=${binding.fixture.material.id}`),
          Promise.all(binding.fixture.lots.map((lot) => apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(lot.qrCode)}`))),
          movementReader.snapshot(),
        ]);
        const finalLots = records(finalLotsPayload).filter((row) => binding.fixture.lots.some((expected) => Number(row.id) === Number(expected.id)));
        const finalInventoryRows = records(finalInventoryPayload);
        const finalInventory = finalInventoryRows.find((row) => Number(row.material_id || row.material?.id) === Number(binding.fixture.material.id)) ||
          { material_id: binding.fixture.material.id, available_quantity: 0 };
        const outcome = run11.assertRun11FollowupOperationConsumesRemainder({ binding: firstOrderBinding, firstState,
          firstOrder: finalFirstOrder, followupOrder: finalFollowupOrder, followupItemId: followupLine.id,
          lots: finalLots, inventory: finalInventory, movements: finalMovements, traceability: JSON.stringify(finalTrace) });
        if (JSON.stringify({ order: stateAfterFirstScan.order, lots: stateAfterFirstScan.lots,
          inventory: stateAfterFirstScan.inventory, traceability: stateAfterFirstScan.traceability }) !== immutableFirstSnapshot) {
          fail('RUN11_FIRST_SNAPSHOT_MUTATED', 'The captured application readback after operation one changed while the follow-up order ran.');
        }
        assert.equal(outcome.duplicateDebitCount, 0);
      } finally {
        await movementReader.close();
      }

      // This second global gate confirms all 60 guards and the sealed v3
      // fingerprint remained intact after the real visible operations.
      await phase('FINAL_READ_ONLY_GATE', () => industrialGlobalSetup(), 60000);
      await test.info().attach('RUN11 TEST_ONLY evidence summary', { body: JSON.stringify({
        run: 'RUN-11', status: 'EXECUTED_VERIFIED', targetDatabase: run11.TARGET_DATABASE,
        instanceId: expectedInstanceId, executionKey: EXECUTION_KEY, namespace,
        qrReadAuthorization: { role: qrReadActor.role, area: qrReadActor.area, permission: qrReadActor.permission, source: qrReadActor.source },
        extensionFileSha256: fixture.extensionFileSha256, orderNumber: binding.fixture.order.orderNumber,
        quantityBalanceKg: '500=250+250', visibleOperations: 2,
      }, null, 2), contentType: 'application/json' });
    } finally {
      await Promise.all([warehouseContext.close(), processContext.close(), stockContext.close()]);
    }
  });
});

module.exports = { verifyV2Chain, responseValue, records, clickAndObserveUiWrite };
