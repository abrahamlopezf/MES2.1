'use strict';

// RUN-07 TEST_ONLY prerequisites are created only by existing visible forms.
// This opt-in preparation does not call database writes or invoke SQL.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, readField, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const extensionV3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const run07 = require('./run07-production-change.visible.v3.cjs');
const provisioner = require('./run07-production-change.provisioner.v3.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const { loadWarehouseAdminCredentials } = require('./run11-visible-runner.v2.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-api.v1.cjs');
const { loadMixApprover: loadSealedMixApprover, assertSeparateApprover } = require('./run-mix-approver.v4.cjs');

const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const APPROVAL_STORE = path.resolve(LOCAL, 'TraceFlow');
const ACTOR_FILE = path.join(STORE, 'industrial-accounts.env');
const APPROVAL_FILE = path.join(LOCAL, 'TraceFlow', 'qa-access-credentials', 'qa-manual-access.txt');
const API = provisioner.API_ORIGIN;
const UI = provisioner.UI_ORIGIN;
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const WORKSPACE_ROOT = path.resolve(__dirname, '../..');
const BINDING_FILE = path.join(STORE, 'run07-production-change-binding.v3.json');
const OPERATION_LOCK_FILE = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
const ENABLED = process.env.TRACEFLOW_RUN07_PREP_VISIBLE === '1';
const REVIEWED = process.env.TRACEFLOW_RUN07_REVIEWED === '1';
const WRITE_LEASE = process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-07';
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function responseData(body) { return body?.data?.data ?? body?.data ?? body; }
function records(payload) {
  const value = responseData(payload);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'lotes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}
function roundKg(value) { return Number(Number(value).toFixed(3)); }

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function protectedRead(file, allowedRoot, label) {
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realRoot, realFile) ||
        isInside(fs.realpathSync(WORKSPACE_ROOT), realFile)) throw new Error('protected path check failed');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    fail('RUN07_PROTECTED_INPUT_UNAVAILABLE', `${label} is unavailable or outside the protected local TraceFlow store.`);
  }
}

function assertProtectedStore() {
  if (path.win32.normalize(LOCAL).toLowerCase() !== path.win32.normalize(REQUIRED_LOCAL_APP_DATA).toLowerCase()) {
    fail('RUN07_PROTECTED_STORE_ROOT_MISMATCH', 'RUN-07 requires the authorized user LOCALAPPDATA root; no UI operation was attempted.');
  }
  const realStore = fs.realpathSync(STORE);
  if (!isInside(fs.realpathSync(LOCAL), realStore) || isInside(fs.realpathSync(WORKSPACE_ROOT), realStore)) {
    fail('RUN07_PROTECTED_STORE_INVALID', 'RUN-07 evidence store is not a protected path outside the repository.');
  }
}

function loadActor(role, area) {
  const source = protectedRead(ACTOR_FILE, STORE, 'Protected TEST_ONLY industrial actor credentials');
  const matches = parseProfileAccounts(source).filter((account) => roleCode(account.role) === role && areaCode(account.area) === area &&
    (role === 'SUP_ALM' ? /^qa_/i : /^qa_release_/i).test(account.username || '') && account.password);
  if (matches.length !== 1) fail('RUN07_ACTOR_AMBIGUOUS', `Protected TEST_ONLY actor ${role}/${area} is missing or ambiguous; no UI operation was attempted.`);
  return matches[0];
}

function loadMixApprover() {
  return loadSealedMixApprover(LOCAL);
}

function acquireWriteLock() {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let fd;
  try { fd = fs.openSync(OPERATION_LOCK_FILE, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('RUN07_WRITE_LOCK_HELD', 'Another industrial QA writer holds the serialization lease; no RUN-07 UI action was attempted.');
    throw error;
  }
  fs.writeFileSync(fd, token, 'utf8');
  fs.fsyncSync(fd);
  return () => {
    try {
      fs.closeSync(fd);
      if (fs.readFileSync(OPERATION_LOCK_FILE, 'utf8') === token) fs.unlinkSync(OPERATION_LOCK_FILE);
    } catch { /* Fail closed on a stale lock; a human coordinator can inspect it. */ }
  };
}

function createProtectedJournal(file, initialEvent) {
  const root = fs.realpathSync(STORE);
  if (fs.existsSync(file)) fail('RUN07_PREP_JOURNAL_EXISTS', 'RUN-07 preparation journal already exists; duplicate UI setup is refused.');
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(initialEvent)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error.code === 'EEXIST') fail('RUN07_PREP_JOURNAL_EXISTS', 'RUN-07 preparation journal already exists; duplicate UI setup is refused.');
    throw error;
  }
  const real = fs.realpathSync(file);
  if (!isInside(root, real) || isInside(fs.realpathSync(WORKSPACE_ROOT), real) || !fs.lstatSync(file).isFile()) {
    fail('RUN07_PREP_JOURNAL_PATH_INVALID', 'RUN-07 preparation evidence was not created in the protected local store.');
  }
  return (event) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(file))) {
      fail('RUN07_PREP_JOURNAL_PATH_INVALID', 'RUN-07 append-only journal changed path or file type.');
    }
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
    const readFd = fs.openSync(file, 'r');
    try { fs.fsyncSync(readFd); } finally { fs.closeSync(readFd); }
  };
}

async function loginVisible(page, account, expectedRole, expectedArea) {
  await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponse;
  if (response.status() !== 200) fail('RUN07_LOGIN_FAILED', `Protected ${expectedRole} login returned HTTP ${response.status()}; credentials were not exposed.`);
  const body = responseData(await response.json().catch(() => null));
  const user = body?.user || body?.data?.user;
  if (!user || roleCode(user.role?.code || user.role?.name || user.role) !== expectedRole || areaCode(user.area?.code || user.role?.area?.code) !== expectedArea) {
    fail('RUN07_LOGIN_IDENTITY_MISMATCH', `Visible login did not confirm the protected ${expectedRole}/${expectedArea} actor.`);
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

async function apiGet(page, pathname) {
  const url = new URL(pathname, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/')) fail('RUN07_GET_SCOPE_INVALID', 'RUN-07 readback GET escaped the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) {
    fail('RUN07_READBACK_HTTP_FAILED', `Authenticated GET ${url.pathname} failed with HTTP ${result.status}.`);
  }
  return responseData(result.body);
}

function assertAuthMe(current, expectedRole, expectedArea, permissionsAll) {
  const role = roleCode(current?.role?.code || current?.role?.name || current?.role);
  const area = areaCode(current?.area?.code || current?.role?.area?.code);
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const missing = permissionsAll.filter((permission) => !permissions.includes(permission.toLowerCase()));
  if (role !== expectedRole || area !== expectedArea || !Number(current?.id) || !Number(current?.area?.id) || missing.length) {
    fail('RUN07_EFFECTIVE_PERMISSION_MISSING', `Live /api/auth/me did not prove ${expectedRole}/${expectedArea} and the required effective permissions (${missing.join(', ') || 'identity'}).`);
  }
  return Object.freeze({ userId: Number(current.id), areaId: Number(current.area.id), role, area, permissions });
}

async function performUiWrite(page, { pathname, action, validatePayload, validateRequest, label } = {}) {
  const expected = new URL(pathname, API);
  if (expected.origin !== API || !expected.pathname.startsWith('/api/')) fail('RUN07_UI_WRITE_SCOPE_INVALID', 'Every RUN-07 mutation must remain on the authorized loopback API.');
  let dispatchCount = 0;
  let observedPayload = null;
  let gateError = null;
  const routePattern = `**${expected.pathname}`;
  const routeGate = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== API || url.pathname !== expected.pathname || request.method() !== 'POST') return route.continue();
    dispatchCount += 1;
    try {
      observedPayload = request.postDataJSON();
      validatePayload?.(observedPayload);
      validateRequest?.(request, observedPayload);
      return route.continue();
    } catch (error) {
      gateError = error;
      return route.abort();
    }
  };
  await page.route(routePattern, routeGate);
  try {
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === API && url.pathname === expected.pathname && response.request().method() === 'POST';
    }, { timeout: 30000 });
    await action();
    let response;
    try { response = await responsePromise; }
    catch (error) {
      if (gateError) throw gateError;
      throw new Error(`Visible ${label || 'RUN-07'} POST outcome is unknown; it was not retried (${expected.pathname}).`);
    }
    if (dispatchCount !== 1) fail('RUN07_UI_WRITE_COUNT_INVALID', `Visible ${label || 'RUN-07'} expected one POST but observed ${dispatchCount}.`);
    if (!response.ok()) fail('RUN07_UI_WRITE_REJECTED', `Visible ${label || 'RUN-07'} POST returned HTTP ${response.status()}; no retry was attempted.`);
    const body = responseData(await response.json().catch(() => null));
    return Object.freeze({ status: response.status(), payload: observedPayload, body, response });
  } finally {
    await page.unroute(routePattern, routeGate).catch(() => {});
  }
}

async function authorizeMixThroughVisibleUi(page, { approver, actorUserId } = {}) {
  assertSeparateApprover(approver, actorUserId);
  const expected = new URL('/api/auth/authorize-extrusion-mix', API);
  let dispatchCount = 0;
  let approverIdentity = null;
  let gateError = null;
  const routePattern = `**${expected.pathname}`;
  const gate = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== API || url.pathname !== expected.pathname || request.method() !== 'POST') return route.continue();
    dispatchCount += 1;
    try {
      const payload = request.postDataJSON();
      if (dispatchCount !== 1 || String(payload?.identifier || '').trim() !== String(approver.username) ||
          String(payload?.password || '') !== String(approver.password) || !Number(actorUserId)) {
        fail('RUN07_TEMP_APPROVAL_REQUEST_MISMATCH', 'The visible Admin/Superadmin approval POST did not use the single protected approver account for this distinct supervisor actor.');
      }
      return route.continue();
    } catch (error) {
      gateError = error;
      return route.abort();
    }
  };
  await page.route(routePattern, gate);
  try {
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === API && url.pathname === expected.pathname && response.request().method() === 'POST';
    }, { timeout: 60000 });
    await page.getByRole('button', { name: 'Autorizar y preparar mezcla', exact: true }).click();
    let response;
    try { response = await responsePromise; }
    catch (error) {
      if (gateError) throw gateError;
      throw new Error('Visible temporary Admin/Superadmin approval outcome is unknown; it was not retried.');
    }
    if (dispatchCount !== 1 || response.status() !== 200) {
      fail('RUN07_TEMP_APPROVAL_REJECTED', `The genuine temporary approval route returned HTTP ${response.status()} after ${dispatchCount} dispatch(es); no retry was attempted.`);
    }
    const approval = responseData(await response.json().catch(() => null));
    const role = roleCode(approval?.approver?.role);
    if (!approval?.token || !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(role)) {
      fail('RUN07_TEMP_APPROVAL_IDENTITY_INVALID', 'The temporary approval endpoint did not confirm an authorized global Admin/Superadmin identity.');
    }
    approverIdentity = Object.freeze({ role, name: String(approval.approver?.name || '') });
    return approverIdentity;
  } finally {
    await page.unroute(routePattern, gate).catch(() => {});
  }
}

function tokenCode(token) { return String(token?.industrialCode || token?.qr_code || token?.qrCode || '').trim(); }

async function readBatchAndTokens(page, batchId, namespace, areaCode, expectedCount) {
  const batch = await apiGet(page, `/api/qr/batches/${encodeURIComponent(batchId)}`);
  if (Number(batch?.id) !== Number(batchId) || !String(batch?.notes || '').includes(namespace) ||
      !String(batch.notes).includes('TEST_ONLY') || normalized(batch?.assigned_area?.code) !== areaCode) {
    fail('RUN07_QR_BATCH_READBACK_MISMATCH', 'Generated QR batch does not match its exact run namespace, TEST_ONLY marker, and assigned area.');
  }
  const tokens = records(batch.tokens || batch.codes || []);
  if (tokens.length !== expectedCount) fail('RUN07_QR_BATCH_COUNT_MISMATCH', `RUN-07 QR batch expected ${expectedCount} persisted identities but read back ${tokens.length}.`);
  const values = [];
  for (const token of tokens) {
    const code = tokenCode(token);
    if (!code || values.some((row) => normalized(row.code) === normalized(code))) fail('RUN07_QR_IDENTITY_INVALID', 'Generated QR batch contains a missing or duplicate QR identity.');
    const lookup = await apiGet(page, `/api/qr/lookup/${encodeURIComponent(code)}`);
    const qr = lookup?.qr || lookup;
    if (Number(qr?.batch_id || qr?.batch?.id) !== Number(batchId) || normalized(qr?.qr_code) !== normalized(code) ||
        qr?.is_active !== true || !['UNASSIGNED', 'ASSIGNED', 'ACTIVE', 'GENERATED'].includes(normalized(qr?.status)) ||
        normalized(qr?.assigned_area?.code) !== areaCode) {
      fail('RUN07_QR_READBACK_MISMATCH', 'Generated QR readback differs from its exact active TEST_ONLY batch and area.');
    }
    values.push(Object.freeze({ id: Number(token.id || token.qrCodeId || qr.id), code, lookup: qr }));
  }
  return Object.freeze({ batch, tokens: Object.freeze(values) });
}

async function createQrBatchThroughUi(page, { area, quantity, namespace, label, journal, qrReadPage } = {}) {
  await page.goto(`${UI}/identity/generate`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Generar Nuevo Lote/ }).click();
  await expect(page.getByRole('heading', { name: 'Generar Nuevo Lote' })).toBeVisible();
  await page.locator('select').first().selectOption(area === 'ALMACEN' ? 'ALM' : 'EXT');
  await page.getByPlaceholder('Ej. 100').fill(String(quantity));
  await page.locator('#generate-batch-notes').fill(`[${namespace}] TEST_ONLY RUN-07 ${label}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'QR_BATCH', area, quantity, notesMarker: namespace });
  const result = await performUiWrite(page, {
    pathname: '/api/qr/batches', label: `${label} QR batch`,
    validatePayload: (payload) => {
      if (Number(payload?.quantity) !== quantity || normalized(payload?.area_code) !== area ||
          !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_QR_BATCH_REQUEST_MISMATCH', `QR UI did not submit the exact ${quantity}-code ${area} TEST_ONLY fixture.`);
      }
    },
    action: () => page.getByRole('button', { name: 'Generar Lote', exact: true }).click(),
  });
  const batch = result.body?.batch || result.body;
  if (!Number(batch?.id)) fail('RUN07_QR_BATCH_RESPONSE_MISSING', 'Visible QR generation did not return its persisted batch ID.');
  const readback = await readBatchAndTokens(qrReadPage, batch.id, namespace, area, quantity);
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'QR_BATCH', area, batchId: Number(batch.id),
    batchCode: String(readback.batch.batch_code), qrCount: readback.tokens.length, qrCodes: readback.tokens.map((row) => row.code) });
  return readback;
}

function findExact(rows, predicate, code, message) {
  const matches = (Array.isArray(rows) ? rows : []).filter(predicate);
  if (matches.length !== 1) fail(code, message);
  return matches[0];
}

function buildRecipe(detail, scenarioFormula, materialIds) {
  if (Number(detail?.id) !== Number(scenarioFormula.formulaId) || detail?.code !== scenarioFormula.formulaCode ||
      detail?.is_active !== true || Number(detail?.batch_size_kg) !== 250 || !Array.isArray(detail?.items) || detail.items.length !== 6) {
    fail('RUN07_FORMULA_DETAIL_MISMATCH', `Live formula detail differs from the sealed RUN-07 formula ${scenarioFormula.formulaCode}.`);
  }
  const allowedMaterialIds = new Set(materialIds.map(Number));
  const items = detail.items.map((item) => {
    const materialId = Number(item.material_id || item.material?.id);
    const quantity = Number(item.required_quantity);
    const eligibleIds = (item.allowed_material_ids || [materialId]).map(Number);
    if (!allowedMaterialIds.has(materialId) || eligibleIds.length !== 1 || eligibleIds[0] !== materialId ||
        !Number.isFinite(quantity) || quantity <= 0 || normalized(item.unit || item.ingredient_unit || 'KG') !== 'KG') {
      fail('RUN07_FORMULA_INGREDIENT_CONTRACT_INVALID', 'RUN-07 recipes must use only the six sealed dedicated TEST_ONLY materials in KG with backend-reported required quantities.');
    }
    return Object.freeze({ ingredientId: Number(item.id), materialId, quantity: roundKg(quantity), item });
  });
  if (new Set(items.map((item) => item.materialId)).size !== 6 || Math.abs(items.reduce((sum, item) => sum + item.quantity, 0) - 250) > 0.005) {
    fail('RUN07_FORMULA_MASS_BALANCE_INVALID', 'Each sealed RUN-07 formula must contain six distinct ingredients totaling exactly 250 kg according to the application readback.');
  }
  return Object.freeze({ detail, items: Object.freeze(items) });
}

function mapReceiptQuantities(sourceRecipe, targetRecipe) {
  const totals = new Map();
  for (const row of [...sourceRecipe.items, ...targetRecipe.items]) {
    totals.set(row.materialId, roundKg((totals.get(row.materialId) || 0) + row.quantity));
  }
  if (totals.size !== 6 || [...totals.values()].some((amount) => !(amount > 0))) {
    fail('RUN07_RECEIPT_QUANTITY_CONTRACT_INVALID', 'The two sealed recipes must resolve to one positive combined TEST_ONLY receipt amount for each of the six materials.');
  }
  return totals;
}

async function preflightMaterialReceivability(adminPage, scenario, qrReadPage, stockPage, chain) {
  const [materialsPayload, locationsPayload, unitsPayload, batchesPayload, areasPayload] = await Promise.all([
    apiGet(adminPage, '/api/materials?pageSize=10000'),
    apiGet(adminPage, '/api/locations?pageSize=10000'),
    apiGet(adminPage, '/api/material-units?pageSize=10000'),
    apiGet(qrReadPage, '/api/qr/batches?limit=500'),
    apiGet(qrReadPage, '/api/areas'),
  ]);
  const materialRows = records(materialsPayload);
  const units = records(unitsPayload);
  const receivingLocation = findExact(records(locationsPayload), (row) => normalized(row.code) === 'TEST_ONLY_QA_RECEIVING' && row.is_active === true,
    'RUN07_TEST_LOCATION_UNAVAILABLE', 'The named active TEST_ONLY receiving location is unavailable; no receipt was started.');
  const area = findExact(records(areasPayload), (row) => normalized(row.code) === 'ALMACEN' && row.is_active === true,
    'RUN07_WAREHOUSE_AREA_UNAVAILABLE', 'The active Almacén area needed for QR and receipt readbacks is unavailable.');
  if (Number(receivingLocation.area_id ?? receivingLocation.area?.id) !== Number(area.id)) {
    fail('RUN07_TEST_LOCATION_AREA_MISMATCH', 'The named TEST_ONLY receiving location is not in the active Almacén area.');
  }
  const materials = [];
  for (const materialId of scenario.references.materialIds.map(Number)) {
    const material = findExact(materialRows, (row) => Number(row.id) === materialId,
      'RUN07_MATERIAL_NOT_UNIQUE', 'A sealed RUN-07 material ID is not unique in the live application catalog.');
    const baseUnitId = Number(material.base_unit_id || material.base_unit?.id);
    const unit = findExact(units, (row) => Number(row.id) === baseUnitId && normalized(row.code) === 'KG' && row.is_active === true,
      'RUN07_MATERIAL_UNIT_MISMATCH', `Material ${materialId} does not resolve to an active KG base unit using its persisted base_unit_id.`);
    const evidence = chain.document.extensionEvidence;
    const index = evidence.insertedRecordIds.materialIds.map(Number).indexOf(materialId);
    const sealed = evidence.fixtureCatalog.materials[index];
    if (!sealed || material.is_active !== true || !String(sealed.name || '').includes('TEST_ONLY') ||
        !String(sealed.internal_code || '').includes('TEST-ONLY') || material.internal_code !== sealed.internal_code ||
        material.name !== sealed.name || material.description !== sealed.description || !String(material.description || '').includes(scenario.fixtureNamespace)) {
      fail('RUN07_MATERIAL_PROVENANCE_MISMATCH', `Material ${materialId} is not an active, namespaced TEST_ONLY fixture.`);
    }
    const [lotsPayload, inventoryPayload] = await Promise.all([
      apiGet(stockPage, `/api/warehouse/inventory/${materialId}/lotes`),
      apiGet(stockPage, `/api/warehouse/inventory?material_id=${materialId}`),
    ]);
    const lots = records(lotsPayload);
    const inventory = records(inventoryPayload).find((row) => Number(row.material_id || row.material?.id) === materialId);
    const quantity = Number(inventory?.available_quantity ?? inventory?.amount ?? 0);
    if (lots.some((row) => row.is_active === true && Number(row.available_amount) > 0) || quantity !== 0) {
      fail('RUN07_MATERIAL_STOCK_NOT_EMPTY', `Dedicated material ${materialId} already has stock; RUN-07 will not consume or reuse an existing lot.`);
    }
    materials.push(Object.freeze({ material, unit, lots, inventoryKg: quantity }));
  }
  if (records(batchesPayload).some((batch) => String(batch.notes || '').includes(scenario.fixtureNamespace))) {
    fail('RUN07_NAMESPACE_ALREADY_USED', 'The exact RUN-07 namespace already appears in QR batches; duplicate setup is refused.');
  }
  return Object.freeze({ materials: Object.freeze(materials), receivingLocation, area });
}

async function receiveMaterialThroughUi(adminPage, { namespace, material, unit, location, qrCode, quantity, receiptIndex, journal, stockPage } = {}) {
  const folio = `${namespace}-TEST_ONLY-RECEIPT-${String(receiptIndex).padStart(2, '0')}`;
  await adminPage.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(qrCode)}`, { waitUntil: 'domcontentloaded' });
  await expect(adminPage.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await adminPage.getByText('Buscar por código o nombre...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  const materialOption = adminPage.getByText((text) => {
    const label = String(text).trim();
    const expected = `${material.internal_code} - ${material.name}`;
    return label === expected || label.endsWith(` ${expected}`);
  }, { exact: true });
  if (await materialOption.count() !== 1) fail('RUN07_MATERIAL_OPTION_AMBIGUOUS', 'The exact material label is missing or ambiguous.');
  await materialOption.click();
  await adminPage.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await adminPage.getByText('Seleccionar localidad...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await adminPage.getByText(`${location.code} - ${location.name}`, { exact: true }).click();
  await adminPage.getByPlaceholder('Ej. 1000').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 25').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 12.50').fill('0');
  await adminPage.getByPlaceholder('Ej. Empaque dañado').fill(`${namespace}; TEST_ONLY RUN-07 synthetic material receipt ${receiptIndex}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RECEIPT', materialId: Number(material.id), qrCode, quantity, folio });
  const result = await performUiWrite(adminPage, {
    pathname: '/api/reception', label: `RUN-07 receipt ${receiptIndex}`,
    validatePayload: (payload) => {
      if (normalized(payload?.qr_code_value) !== normalized(qrCode) || Number(payload?.material_id) !== Number(material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(unit.id) ||
          Number(payload?.quantity) !== Number(quantity) || Number(payload?.presentation_quantity) !== Number(quantity) ||
          normalized(payload?.presentation_unit) !== 'KG' || Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== folio || !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_RECEIPT_REQUEST_MISMATCH', 'Visible receipt differs from the exact namespaced material, live KG base unit, zero-cost, and TEST_ONLY quantity contract.');
      }
    },
    action: () => adminPage.getByRole('button', { name: 'Guardar Material', exact: true }).click(),
  });
  await expect(adminPage.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const lotRows = records(await apiGet(stockPage, `/api/warehouse/inventory/${material.id}/lotes`));
  const lot = findExact(lotRows, (row) => String(row.folio || '') === folio &&
    normalized(row.qr_code?.qr_code || row.qr_code?.industrialCode) === normalized(qrCode),
  'RUN07_RECEIPT_LOT_READBACK_MISSING', `Persisted application readback did not find the exact RUN-07 receipt lot ${receiptIndex}.`);
  if (roundKg(lot.available_amount) !== roundKg(quantity) || Number(lot.material_id) !== Number(material.id) || lot.is_active !== true ||
      Number(lot.unit_id || lot.unit?.id) !== Number(unit.id)) {
    fail('RUN07_RECEIPT_LOT_READBACK_MISMATCH', `RUN-07 receipt lot ${receiptIndex} differs from its exact TEST_ONLY material, unit, QR or quantity.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RECEIPT', materialId: Number(material.id),
    lotId: Number(lot.id), qrCode, quantity: roundKg(lot.available_amount), unitId: Number(unit.id), folio });
  return Object.freeze({ lot, qrCode, quantity: roundKg(quantity), materialId: Number(material.id), unitId: Number(unit.id) });
}

async function fillManualScanner(page, expectedCode) {
  const scanner = page.getByRole('button', { name: 'Escribir código', exact: true }).last();
  await scanner.click();
  const field = page.getByPlaceholder('Escribe o pistolea el código QR...').last();
  await field.fill(String(expectedCode));
  await page.getByRole('button', { name: 'Ingresar', exact: true }).last().click();
}

async function scanContainerThroughVisibleUi(page, qrCode) {
  const container = page.getByRole('region', { name: 'Identificación de contenedores de mezcla' });
  await container.getByRole('button', { name: 'Escanear', exact: true }).click();
  await fillManualScanner(page, qrCode);
  await expect(container.getByText(qrCode, { exact: true })).toBeVisible();
  await expect(container.getByText(/1 de 1 QR listos para asignar/)).toBeVisible();
}

async function collectMixInputs(processPage, recipe) {
  const inputs = [];
  for (const [index, row] of recipe.items.entries()) {
    const fifo = (Array.isArray(row.item.fifo_qrs) ? row.item.fifo_qrs : []).filter((candidate) =>
      Number(candidate.material_id || row.materialId) === row.materialId &&
      Number(candidate.amount || candidate.available_amount) >= row.quantity &&
      String(candidate.qr_code || candidate.qr || '').trim());
    if (!row.item.all_materials_available && row.item.all_materials_available !== undefined) {
      fail('RUN07_MIX_INPUT_NOT_AVAILABLE', `Backend formula detail reports material ${row.materialId} unavailable; no mix was submitted.`);
    }
    if (!fifo.length) fail('RUN07_MIX_FIFO_QR_MISSING', `Backend formula detail has no single FIFO QR with ${row.quantity} kg for material ${row.materialId}.`);
    const chosen = fifo[0];
    const qr = String(chosen.qr_code || chosen.qr).trim();
    const amount = roundKg(chosen.amount || chosen.available_amount);
    const button = processPage.getByRole('button', { name: 'Escanear costal/WIP', exact: true }).nth(index);
    await button.click();
    const field = processPage.getByPlaceholder('Ej. QR-LOT-PPA-...-SN1').last();
    await field.fill(qr);
    await processPage.getByRole('button', { name: 'Verificar', exact: true }).last().click();
    await expect(processPage.getByText('QR Hijo Validado con Éxito', { exact: true })).toBeVisible();
    const quantityField = processPage.getByPlaceholder('0.00').last();
    await quantityField.fill(String(row.quantity));
    await processPage.getByRole('button', { name: 'Confirmar Dosificación', exact: true }).click();
    inputs.push(Object.freeze({ qr_code: qr, quantity: row.quantity, material_id: row.materialId, sourceAvailableKg: amount }));
  }
  return Object.freeze(inputs);
}

async function mixThroughVisibleUi(processPage, { scenario, formula, recipe, containerQr, approver, actorUserId, sessionId, journal } = {}) {
  const namespace = scenario.fixtureNamespace;
  const preDetails = await apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(formula.formulaId)}`);
  const currentRecipe = buildRecipe(preDetails, formula, scenario.references.materialIds);
  if (currentRecipe.items.some((item) => !item.item.fifo_qrs?.length)) {
    fail('RUN07_MIX_FIFO_EMPTY', 'Current backend WIP details contain no active FIFO QRs; the mix was not started.');
  }
  await processPage.goto(`${UI}/production/mixing`, { waitUntil: 'domcontentloaded' });
  await processPage.getByRole('button', { name: 'Preparar Nueva Mezcla', exact: true }).click();
  await expect(processPage.getByRole('heading', { name: /preparar mezcla/i })).toBeVisible();
  const formulaSelector = processPage.locator(`select:has(option[value="${Number(formula.formulaId)}"])`).first();
  await formulaSelector.selectOption(String(Number(formula.formulaId)));
  const extruderSelector = processPage.locator('label:has-text("Extrusora destino") + div select');
  await extruderSelector.selectOption(String(Number(scenario.extruderId)));
  await processPage.getByText('Agregar nota (opcional)', { exact: true }).click();
  await processPage.getByLabel('Nota para el registro de mezcla').fill(`[TEST_ONLY ${namespace}] RUN-07 ${formula.color} fixture; shift ${sessionId}`);
  await processPage.getByRole('button', { name: /Continuar a insumos/ }).click();
  await scanContainerThroughVisibleUi(processPage, containerQr);
  const inputs = await collectMixInputs(processPage, currentRecipe);
  const requestNotes = `[TEST_ONLY ${namespace}] RUN-07 ${formula.color} fixture; shift ${sessionId}`;
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX', formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    containerQr, inputCount: inputs.length, inputQrCodes: inputs.map((row) => row.qr_code) });
  let approvalProof = null;
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/mix', label: `RUN-07 mix ${formula.color}`,
    validatePayload: (payload) => {
      const expectedInputs = inputs.map(({ qr_code, quantity, material_id }) => ({ qr_code: normalized(qr_code), quantity: roundKg(quantity), material_id: Number(material_id) })).sort((a, b) => a.material_id - b.material_id);
      const observedInputs = (Array.isArray(payload?.inputs) ? payload.inputs : []).map((row) => ({
        qr_code: normalized(row.qr_code), quantity: roundKg(row.quantity), material_id: Number(row.material_id),
      })).sort((a, b) => a.material_id - b.material_id);
      if (Number(payload?.formula_id) !== Number(formula.formulaId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.container_count) !== 1 || canonicalJson(expectedInputs) !== canonicalJson(observedInputs) ||
          canonicalJson((payload?.container_qr_codes || []).map(normalized)) !== canonicalJson([normalized(containerQr)]) ||
          normalized(payload?.output_color) !== normalized(formula.color) || !String(payload?.notes || '').includes(namespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_MIX_REQUEST_MISMATCH', `Visible mix POST differs from the exact ${formula.color} 250 kg/one-container v3 fixture contract.`);
      }
    },
    validateRequest: (request) => {
      if (!request.headers()['x-extrusion-mix-approval']) {
        fail('RUN07_MIX_APPROVAL_HEADER_MISSING', 'The real mix POST did not carry its server-issued one-use Admin/Superadmin approval.');
      }
    },
    action: async () => {
      const submit = processPage.getByRole('button', { name: /Registrar y encolar mezcla/ });
      await expect(submit).toBeEnabled();
      await submit.click();
      const dialog = processPage.getByRole('dialog', { name: 'Autorizar preparación de mezcla' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Usuario o número de nómina de Admin/Superadmin').fill(approver.username);
      await dialog.getByLabel('Contraseña').fill(approver.password);
      approvalProof = await authorizeMixThroughVisibleUi(processPage, { approver, actorUserId });
    },
  });
  const persistedApproval = result.body?.metadata?.temporary_admin_approval;
  if (!approvalProof || !persistedApproval || persistedApproval.temporary !== true ||
      persistedApproval.operation !== 'EXTRUSION_MIX_PREPARATION' || Number(persistedApproval.actor_user_id) !== Number(actorUserId) ||
      Number(persistedApproval.approver_user_id) !== Number(approver.userId) || Number(persistedApproval.approver_user_id) === Number(actorUserId) ||
      !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(roleCode(persistedApproval.approver_role_code)) ||
      !String(persistedApproval.approver_username || '').trim() || !/^[a-f0-9-]{36}$/i.test(String(persistedApproval.approval_id || '')) ||
      !Number.isFinite(Date.parse(persistedApproval.approved_at))) {
    fail('RUN07_PERSISTED_TEMP_APPROVAL_MISSING', 'The committed preparation did not persist the authentic separate Admin/Superadmin approval metadata for this supervisor actor.');
  }
  const responseObject = result.body?.data || result.body;
  const responseQr = String(responseObject?.queue?.consumption_order_qr_id || responseObject?.consumption_order_qr_id || containerQr);
  if (normalized(responseQr) !== normalized(containerQr)) fail('RUN07_MIX_RESPONSE_QR_MISMATCH', 'Mix response did not bind the exact submitted container QR.');
  const queues = records(await apiGet(processPage, '/api/extrusion/queue'));
  const machine = queues.find((group) => Number(group?.machine?.id) === Number(scenario.extruderId));
  const row = [machine?.active, ...(machine?.waiting || []), ...(machine?.paused || [])].filter(Boolean)
    .find((queue) => normalized(queue.consumption_order_qr_id) === normalized(containerQr));
  if (!row || Number(row.formula_id) !== Number(formula.formulaId) || row.formula?.code !== formula.formulaCode ||
      Number(row.shift_session_id) !== Number(sessionId) || Number(row.container_remaining_quantity_kg) !== 250 ||
      Number(row.output_pti_product_id) !== Number(formula.ptiProductId) || normalized(row.output_pti_color) !== normalized(formula.color)) {
    fail('RUN07_MIX_QUEUE_READBACK_MISMATCH', `Persisted queue readback does not bind the exact ${formula.color} TEST_ONLY formula, PTI, session and 250 kg container.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'MIX', formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    ptiProductId: Number(formula.ptiProductId), containerQr, queueId: Number(row.id), status: row.status,
    remainingKg: Number(row.container_remaining_quantity_kg), inputCount: inputs.length,
    approval: { actorUserId: Number(persistedApproval.actor_user_id), approverUserId: Number(persistedApproval.approver_user_id),
      approverRole: String(persistedApproval.approver_role_code), approvalId: String(persistedApproval.approval_id),
      approvedAt: String(persistedApproval.approved_at) } });
  return Object.freeze({ row, inputs, recipe: currentRecipe, status: row.status, approval: persistedApproval });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function createRackThroughVisibleUi(processPage, { qrCode, namespace, journal } = {}) {
  const addButton = processPage.getByRole('button', { name: 'Crear rack con QR', exact: true });
  await expect(addButton).toBeVisible();
  await addButton.click();
  const dialog = processPage.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Escanear QR virgen para el rack' }).click();
  await fillManualScanner(processPage, qrCode);
  await expect(dialog.getByText(qrCode, { exact: true })).toBeVisible();
  await dialog.locator('#new-rack-capacity').fill('100');
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_CREATE', qrCode, maxCapacityPieces: 100 });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/racks', label: 'RUN-07 TEST_ONLY rack creation',
    validatePayload: (payload) => {
      if (normalized(payload?.virgin_qr_code) !== normalized(qrCode) || Number(payload?.max_capacity) !== 100) {
        fail('RUN07_RACK_REQUEST_MISMATCH', 'Visible rack form did not submit the exact generated TEST_ONLY rack QR and sealed capacity.');
      }
    },
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click(),
  });
  const created = result.body?.rack || result.body;
  const racks = records(await apiGet(processPage, '/api/extrusion/racks'));
  const rack = findExact(racks, (row) => normalized(row.qr_code) === normalized(qrCode),
    'RUN07_RACK_READBACK_MISSING', 'The visible rack registration did not produce one exact application readback.');
  if (Number(rack.max_capacity) !== 100 || Number(rack.current_quantity) !== 0 ||
      (created?.id && Number(created.id) !== Number(rack.id))) fail('RUN07_RACK_READBACK_MISMATCH', 'Persisted TEST_ONLY rack differs from the exact 100-piece virgin rack contract.');
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_CREATE', qrCode, rackId: Number(rack.id),
    rackCode: String(rack.rack_code), maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity) });
  return rack;
}

async function registerSourceProductionThroughUi(processPage, { scenario, sourceQueue, rackQrCodes, journal } = {}) {
  const contract = scenario.syntheticMeasurementContract.sourceProduction;
  await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
  const queueButton = processPage.getByRole('button').filter({ hasText: sourceQueue.consumption_order_qr_id }).first();
  if (await queueButton.count()) await queueButton.click();
  await expect(processPage.getByText(scenario.source.ptiCode, { exact: false })).toBeVisible();
  await processPage.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
  const ingressStep = processPage.locator('.extrusion-ingress-step--count');
  await ingressStep.locator('input[placeholder="0"]').fill(String(contract.pieces));
  const createdRacks = [];
  for (const qrCode of rackQrCodes) {
    createdRacks.push(await createRackThroughVisibleUi(processPage, { qrCode, namespace: scenario.fixtureNamespace, journal }));
  }
  await expect(processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true })).toBeEnabled();
  await processPage.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
  await processPage.getByLabel('Merma / Scrap Operativo Estimado (Kg)').fill(String(contract.estimatedScrapWeightKg));
  await processPage.getByLabel('Motivo de Merma').selectOption(contract.scrapReason);
  await processPage.getByPlaceholder('Ej. natural, azul, negro').fill(String(scenario.source.color));
  await processPage.getByPlaceholder('Observaciones de empaque, lote o turno...')
    .fill(`[TEST_ONLY ${scenario.fixtureNamespace}] Synthetic rack ingress; no physical measurement asserted.`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    ptiProductId: Number(scenario.source.ptiProductId), pieces: Number(contract.pieces), netWeightKg: Number(contract.netWeightKg),
    estimatedScrapWeightKg: Number(contract.estimatedScrapWeightKg), rackQrCodes });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/rack/scan', label: 'RUN-07 synthetic source PTI ingress',
    validatePayload: (payload) => {
      if (Number(payload?.pti_material_id) !== Number(scenario.source.ptiProductId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.quantity) !== Number(contract.pieces) || Number(payload?.estimated_scrap_weight_kg) !== Number(contract.estimatedScrapWeightKg) ||
          normalized(payload?.scrap_reason) !== normalized(contract.scrapReason) || normalized(payload?.scrap_category) !== 'OPERATIVA' ||
          normalized(payload?.scrap_color) !== normalized(scenario.source.color) || !String(payload?.notes || '').includes(scenario.fixtureNamespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_RACK_INGRESS_REQUEST_MISMATCH', 'Visible PTI ingress differs from the sealed synthetic 200 kg + 10 kg scrap TEST_ONLY contract.');
      }
    },
    action: () => processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click(),
  });
  const body = result.body?.data || result.body;
  const productionEntries = Array.isArray(body?.production_entries) ? body.production_entries : (body?.production_entry ? [body.production_entry] : []);
  const totalEntryNetKg = roundKg(productionEntries.reduce((sum, row) => sum + Number(row?.net_weight_kg || 0), 0));
  const totalEntryConsumedKg = roundKg(productionEntries.reduce((sum, row) => sum + Number(row?.mixture_consumed_kg || 0), 0));
  const totalEntryPieces = productionEntries.reduce((sum, row) => sum + Number(row?.pieces || 0), 0);
  const createdRackIds = createdRacks.map((rack) => Number(rack.id)).sort((a, b) => a - b);
  const productionRackIds = productionEntries.map((row) => Number(row?.rack_id)).sort((a, b) => a - b);
  if (!body?.production_entry || productionEntries.length !== Number(contract.rackCount) ||
      canonicalJson(productionRackIds) !== canonicalJson(createdRackIds) || totalEntryNetKg !== Number(contract.netWeightKg) ||
      totalEntryConsumedKg !== Number(contract.netWeightKg) + Number(contract.estimatedScrapWeightKg) ||
      totalEntryPieces !== Number(contract.pieces) || !body?.scrap_logged ||
      Number(body.scrap_logged.estimated_weight_kg) !== Number(contract.estimatedScrapWeightKg) ||
      body.scrap_logged.actual_weight_kg !== null) {
    fail('RUN07_RACK_INGRESS_RESPONSE_MISMATCH', 'Committed ingress did not return two exact rack allocations whose production entries total 200 kg/200 pieces plus 10 kg estimated scrap.');
  }
  const [balance, queueGroups, rackRows, mixTraceability, rackTraceability] = await Promise.all([
    apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    apiGet(processPage, '/api/extrusion/queue'),
    apiGet(processPage, '/api/extrusion/racks'),
    apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    Promise.all(rackQrCodes.map((qrCode) => apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(qrCode)}`))),
  ]);
  if (Number(balance.batch_size_kg) !== 250 || Number(balance.good_output_kg) !== 200 || Number(balance.total_scrap_kg) !== 10 ||
      Number(balance.remaining_mixture_kg) !== 40 || Number(balance.scrap_records_count) !== 1) {
    fail('RUN07_SOURCE_PRODUCTION_BALANCE_MISMATCH', 'Persisted mass-balance readback does not reconcile 250 = 200 + 10 + 40 kg.');
  }
  const group = records(queueGroups).find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
  const active = group?.active;
  const sourceRackRows = records(rackRows).filter((row) => rackQrCodes.some((code) => normalized(row.qr_code) === normalized(code)));
  if (Number(active?.id) !== Number(sourceQueue.id) || active.status !== 'ACTIVA' ||
      Number(active.container_remaining_quantity_kg) !== 40 || sourceRackRows.length !== 2 ||
      sourceRackRows.reduce((sum, row) => sum + Number(row.current_quantity), 0) !== Number(contract.pieces) ||
      sourceRackRows.some((row) => Number(row.current_pti_product_id) !== Number(scenario.source.ptiProductId) ||
        Number(row.current_quantity) !== Number(contract.rackCapacityPieces) || Number(row.max_capacity) !== Number(contract.rackCapacityPieces) ||
        Number(row.custody_shift_session_id) !== Number(sourceQueue.shift_session_id)) ||
      canonicalJson(sourceRackRows.map((row) => Number(row.id)).sort((a, b) => a - b)) !== canonicalJson(createdRackIds)) {
    fail('RUN07_SOURCE_QUEUE_OR_RACK_READBACK_MISMATCH', 'Persisted rack custody or active source queue differs from the authorized TEST_ONLY production.');
  }
  const mixGenealogy = JSON.stringify(mixTraceability);
  if (!rackQrCodes.every((qrCode) => mixGenealogy.includes(qrCode))) {
    fail('RUN07_TRACEABILITY_READBACK_MISSING', 'Persisted source mixture genealogy does not include both TEST_ONLY rack QR identities.');
  }
  for (const entry of productionEntries) {
    const rack = sourceRackRows.find((row) => Number(row.id) === Number(entry.rack_id));
    const rackProof = rack && rackTraceability.find((proof) => normalized(proof?.scanned_code) === normalized(rack.qr_code));
    const event = rackProof?.traceability_events?.find((candidate) => candidate.event_type === 'PRODUCCION_EXTRUSION' &&
      candidate.entity_type === 'ExtrusionProductionEntry' && String(candidate.entity_id) === String(entry.id));
    if (!rackProof || rackProof.traceable_item?.metadata?.pti_code !== scenario.source.ptiCode ||
        String(event?.metadata?.mixture_qr || '') !== String(sourceQueue.consumption_order_qr_id)) {
      fail('RUN07_TRACEABILITY_READBACK_MISSING', 'A rack QR readback does not bind its persisted production entry to the source mix and exact TEST_ONLY PTI.');
    }
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    productionEntryIds: productionEntries.map((row) => Number(row.id)), scrapId: Number(body.scrap_logged.id), goodKg: Number(balance.good_output_kg),
    estimatedScrapKg: Number(balance.total_scrap_kg), remainingKg: Number(balance.remaining_mixture_kg), rackIds: sourceRackRows.map((row) => Number(row.id)) });
  return Object.freeze({ balance, active, productionEntry: body.production_entry, productionEntries: Object.freeze(productionEntries),
    scrap: body.scrap_logged, racks: Object.freeze(sourceRackRows) });
}

async function assertQrNamespaceFresh(adminPage, processPage, scenario, bindingFile, journalFile) {
  if (fs.existsSync(bindingFile) || fs.existsSync(journalFile)) fail('RUN07_NAMESPACE_ARTIFACT_EXISTS', 'A RUN-07 v3 binding or preparation journal already exists; no duplicate setup is allowed.');
  const [batches, queues, materials] = await Promise.all([
    apiGet(processPage, '/api/qr/batches?limit=500'),
    apiGet(processPage, '/api/extrusion/queue'),
    apiGet(adminPage, '/api/materials?pageSize=10000'),
  ]);
  if (records(batches).some((row) => String(row.notes || '').includes(scenario.fixtureNamespace))) {
    fail('RUN07_NAMESPACE_ALREADY_USED', 'The sealed RUN-07 TEST_ONLY namespace already has QR batches; duplicate setup is refused.');
  }
  if (JSON.stringify(queues).includes(scenario.fixtureNamespace) ||
      records(materials).some((row) => scenario.references.materialIds.map(Number).includes(Number(row.id)) &&
        String(row.description || '').includes(scenario.fixtureNamespace) === false)) {
    fail('RUN07_NAMESPACE_READBACK_MISMATCH', 'The exact sealed namespace is not cleanly isolated from any preexisting run records.');
  }
}

async function assertQueueMachineEmpty(processPage, machineId) {
  const groups = records(await apiGet(processPage, '/api/extrusion/queue'));
  const group = groups.find((row) => Number(row?.machine?.id) === Number(machineId));
  if (!group || group.active || (group.waiting || []).length || (group.paused || []).length) {
    fail('RUN07_MACHINE_QUEUE_NOT_EMPTY', 'EXT-02 has existing active, waiting or paused work; RUN-07 will not queue behind or modify it.');
  }
  return group;
}

async function prepareScenarioReadbacks(adminPage, processPage, stockPage, chain, expectedInstanceId) {
  const targetResponse = await processPage.request.get(`${API}/api/health/test-target`);
  const target = assertIndustrialTargetResponse(targetResponse.status(), await targetResponse.json().catch(() => null), expectedInstanceId);
  const scenario = run07.scenarioFor(chain);
  if (!scenario || scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || scenario.extruderCode !== 'EXT-02' ||
      Number(scenario.extruderId) !== 2 || scenario.source.color !== 'AZUL' || scenario.target.color !== 'VERDE' ||
      Number(scenario.source.batchSizeKg) !== 250 || Number(scenario.target.batchSizeKg) !== 250 ||
      Number(scenario.source.containerCount) !== 1 || Number(scenario.target.containerCount) !== 1 ||
      scenario.syntheticMeasurementContract?.sourceProduction?.physicalEvidence !== false) {
    fail('RUN07_V3_SCENARIO_INVALID', 'The protected v3 seal does not define the exact one-container 250 kg A/B scenario and synthetic source production contract.');
  }
  const supervisorMe = assertAuthMe(await apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
  const adminMe = assertAuthMe(await apiGet(adminPage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
  if (!['qr.generate', 'qr.create'].some((permission) => adminMe.permissions.includes(permission))) fail('RUN07_QR_GENERATE_PERMISSION_MISSING', 'ADMIN_ALM lacks effective QR generation permission.');
  const stockAuth = validateWarehouseObserverIdentity(200, await apiGet(stockPage, '/api/auth/me'), adminMe.areaId);
  if (!stockAuth.valid) fail('RUN07_STOCK_OBSERVER_INVALID', 'SUP_ALM did not prove effective inventory and lot read access.');
  const session = await apiGet(processPage, '/api/extrusion/shifts/session/active');
  if (session?.status !== 'ABIERTO' || !Number.isSafeInteger(Number(session.id)) || Number(session.supervisor_id || session.supervisor?.id) !== supervisorMe.userId) {
    fail('RUN07_SHIFT_POLICY_BLOCKED', 'No exact active shift owned by the protected RUN-07 supervisor is available; the runner will not open or reassign a shift.');
  }
  const [machines, formulasPayload, ptisPayload, formulaSourceDetail, formulaTargetDetail, materialPrep, racksPayload] = await Promise.all([
    apiGet(processPage, '/api/extrusion/machines'),
    apiGet(processPage, '/api/extrusion/floor-formulas'),
    apiGet(processPage, '/api/extrusion/pti-products?is_active=true'),
    apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(scenario.source.formulaId)}`),
    apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(scenario.target.formulaId)}`),
    preflightMaterialReceivability(adminPage, scenario, processPage, stockPage, chain),
    apiGet(processPage, '/api/extrusion/racks'),
  ]);
  if (!records(machines).some((row) => Number(row.id) === 2 && row.code === 'EXT-02' && Number(row.machine_number) === 2 && row.is_active === true)) {
    fail('RUN07_MACHINE_READBACK_INVALID', 'Live machine GET did not confirm the exact active EXT-02/id 2.');
  }
  const formulaSource = findExact(records(formulasPayload), (row) => Number(row.id) === Number(scenario.source.formulaId) && row.code === scenario.source.formulaCode,
    'RUN07_SOURCE_FORMULA_MISSING', 'Live formula catalog does not contain the exact sealed source formula A.');
  const formulaTarget = findExact(records(formulasPayload), (row) => Number(row.id) === Number(scenario.target.formulaId) && row.code === scenario.target.formulaCode,
    'RUN07_TARGET_FORMULA_MISSING', 'Live formula catalog does not contain the exact sealed target formula B.');
  if (formulaSource.is_active !== true || formulaTarget.is_active !== true || Number(formulaSource.batch_size_kg) !== 250 || Number(formulaTarget.batch_size_kg) !== 250) {
    fail('RUN07_FORMULA_CATALOG_MISMATCH', 'Live RUN-07 formulas are not both active 250 kg formulas.');
  }
  const sourcePti = findExact(records(ptisPayload), (row) => Number(row.id) === Number(scenario.source.ptiProductId) &&
    row.code === scenario.source.ptiCode && Number(row.formula_id) === Number(scenario.source.formulaId),
  'RUN07_SOURCE_PTI_MISSING', 'Live PTI catalog does not contain the exact sealed source PTI linked to formula A.');
  const targetPti = findExact(records(ptisPayload), (row) => Number(row.id) === Number(scenario.target.ptiProductId) &&
    row.code === scenario.target.ptiCode && Number(row.formula_id) === Number(scenario.target.formulaId),
  'RUN07_TARGET_PTI_MISSING', 'Live PTI catalog does not contain the exact sealed target PTI linked to formula B.');
  for (const [pti, formula, color] of [[sourcePti, scenario.source, 'AZUL'], [targetPti, scenario.target, 'VERDE']]) {
    const unitWeight = Number(pti.net_unit_weight_kg ?? pti.unit_weight_kg);
    if (pti.is_active !== true || normalized(pti.color) !== color || unitWeight !== 1 || Number(formula.containerCount) !== 1) {
      fail('RUN07_PTI_CONTRACT_MISMATCH', `Live ${color} PTI differs from the sealed active 1 kg synthetic output identity.`);
    }
  }
  const ids = scenario.references.materialIds.map(Number);
  const sourceRecipe = buildRecipe(formulaSourceDetail, scenario.source, ids);
  const targetRecipe = buildRecipe(formulaTargetDetail, scenario.target, ids);
  if (canonicalJson(ids.slice().sort((a, b) => a - b)) !== canonicalJson([...new Set([...sourceRecipe.items, ...targetRecipe.items].map((row) => row.materialId))].sort((a, b) => a - b))) {
    fail('RUN07_MATERIAL_RECIPE_SET_MISMATCH', 'The exact six TEST_ONLY material references do not cover the live A/B formula ingredients.');
  }
  const receiptQuantities = mapReceiptQuantities(sourceRecipe, targetRecipe);
  const sourceProduction = scenario.syntheticMeasurementContract.sourceProduction;
  if (Number(sourceProduction?.pieces) !== 200 || Number(sourceProduction?.netWeightKg) !== 200 ||
      Number(sourceProduction?.estimatedScrapWeightKg) !== 10 || Number(sourceProduction?.rackCapacityPieces) !== 100 ||
      Number(sourceProduction?.rackCount) !== 2 || Number(sourcePti.net_unit_weight_kg ?? sourcePti.unit_weight_kg) !== 1) {
    fail('RUN07_SOURCE_PRODUCTION_CONTRACT_MISMATCH', 'The sealed source production and rack configuration does not reconcile to the fixed 200+10+40 kg balance.');
  }
  const ext2Racks = records(racksPayload).filter((row) => Number(row.custody_shift_session_id || 0) === Number(session.id) ||
    (!row.custody_shift_session_id && Number(row.current_quantity || 0) === 0 && row.status === 'VACIO'));
  if (ext2Racks.length) fail('RUN07_RACK_FIXTURE_ISOLATION_BLOCKED', 'Existing available empty racks could absorb synthetic output; RUN-07 will not modify an unbound rack.');
  await assertQueueMachineEmpty(processPage, scenario.extruderId);
  await assertQrNamespaceFresh(adminPage, processPage, scenario, BINDING_FILE,
    path.join(STORE, `run07-production-change-prep.v3.${scenario.executionKey}.journal.jsonl`));
  return Object.freeze({ target, scenario, session, supervisorMe, adminMe, materialPrep, sourceRecipe, targetRecipe, receiptQuantities,
    sourcePti, targetPti, sourceFormula: formulaSource, targetFormula: formulaTarget });
}

async function addContainerQrToMix(page, qrCode) {
  await page.getByRole('button', { name: 'Escanear', exact: true }).click();
  await fillManualScanner(page, qrCode);
  await expect(page.getByText(qrCode, { exact: true })).toBeVisible();
}

test.describe.serial('RUN-07 v3 · preparación operativa por UI · TEST_ONLY', () => {
  test('prepare six material receipts, source/target mixes, 200+10 source ingress, then seal binding', async ({ browser }, testInfo) => {
    test.setTimeout(720000);
    test.skip(!ENABLED, 'RUN-07 visible fixture writes are opt-in and remain disabled until owner seal and orchestration lease are supplied.');
    if (!REVIEWED || !WRITE_LEASE) fail('RUN07_ORCHESTRATOR_GATE_REQUIRED', 'The orchestrator must review RUN-07 v3 and grant the exclusive writer lease before any UI write.');
    assertProtectedStore();
    if (new URL(UI).origin !== UI || new URL(API).origin !== API) fail('RUN07_ORIGIN_INVALID', 'RUN-07 is pinned to the approved local UI/API origins.');
    const releaseWriteLock = acquireWriteLock();
    let journal;
    let journalFile;
    try {
      const expectedInstanceId = readIndustrialExpectedInstanceId(LOCAL);
      const chain = extensionV3.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId });
      if (!chain || chain.chainVersion !== 3 || chain.version !== 3) fail('RUN07_V3_SEAL_REQUIRED', 'RUN-07 v3 protected seal is missing or invalid; no UI action was attempted.');
      const scenario = run07.scenarioFor(chain);
      if (!scenario?.executionKey || !/^[A-F0-9-]{36}$/i.test(String(scenario.executionKey))) fail('RUN07_EXECUTION_KEY_MISSING', 'The sealed RUN-07 scenario has no execution-bound UUID.');
      const processActor = loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
      const warehouseActor = loadWarehouseAdminCredentials(STORE);
      const stockActor = loadActor('SUP_ALM', 'ALMACEN');
      const approver = loadMixApprover();
      const adminContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
      const processContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
      const stockContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
      for (const context of [adminContext, processContext, stockContext]) context.setDefaultTimeout(15000);
      try {
        const adminPage = await adminContext.newPage();
        const processPage = await processContext.newPage();
        const stockPage = await stockContext.newPage();
        const [adminUser, supervisorUser] = await Promise.all([
          loginVisible(adminPage, warehouseActor, 'ADMIN_ALM', 'ALMACEN'),
          loginVisible(processPage, processActor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION'),
        ]);
        await loginVisible(stockPage, stockActor, 'SUP_ALM', 'ALMACEN');
        if (!Number(adminUser.id) || !Number(supervisorUser.id)) fail('RUN07_LOGIN_USER_ID_MISSING', 'Visible login did not return persisted user identities.');

        // One immediate read-only gate checks exact target, v3 fingerprint and
        // all 60 guards before any visible UI mutation is allowed.
        await industrialGlobalSetup();
        const prepared = await prepareScenarioReadbacks(adminPage, processPage, stockPage, chain, expectedInstanceId);
        const journalName = `run07-production-change-prep.v3.${scenario.executionKey}.journal.jsonl`;
        journalFile = path.join(STORE, journalName);
        journal = createProtectedJournal(journalFile, {
          timestamp: new Date().toISOString(), event: 'PREFLIGHT_VERIFIED', runId: 'RUN-07', testOnly: true,
          target: { database: prepared.target.database, host: prepared.target.host, port: prepared.target.port, instanceId: expectedInstanceId },
          chainSha256: chain.fileSha256, namespace: scenario.fixtureNamespace, executionKey: scenario.executionKey,
          guards: 60, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256,
          supervisorUserId: prepared.supervisorMe.userId, adminAlmUserId: prepared.adminMe.userId, shiftSessionId: Number(prepared.session.id),
        });

        // Three unique batches are generated via the existing UI: six
        // Almacén material QRs, two Extrusión container QRs and two rack QRs.
        const materialBatch = await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'ALMACEN', quantity: 6,
          namespace: scenario.fixtureNamespace, label: 'material inputs', journal });
        const containerBatch = await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'EXTRUSION', quantity: 2,
          namespace: scenario.fixtureNamespace, label: 'mix containers', journal });
        const rackBatch = await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'EXTRUSION', quantity: 2,
          namespace: scenario.fixtureNamespace, label: 'PTI racks', journal });
        const materialRows = prepared.materialPrep.materials.slice().sort((a, b) => Number(a.material.id) - Number(b.material.id));
        const materialTokens = materialBatch.tokens.slice().sort((a, b) => normalized(a.code).localeCompare(normalized(b.code)));
        const receiptRefs = [];
        for (const [index, fixture] of materialRows.entries()) {
          const amount = prepared.receiptQuantities.get(Number(fixture.material.id));
          if (!(amount > 0)) fail('RUN07_RECEIPT_QUANTITY_MISSING', `Sealed ingredient material ${fixture.material.id} has no positive combined recipe amount.`);
          const receipt = await receiveMaterialThroughUi(adminPage, { namespace: scenario.fixtureNamespace,
            material: fixture.material, unit: fixture.unit, location: prepared.materialPrep.receivingLocation,
            qrCode: materialTokens[index].code, quantity: amount, receiptIndex: index + 1, journal, stockPage });
          receiptRefs.push(receipt);
        }
        if (receiptRefs.length !== 6) fail('RUN07_RECEIPT_COUNT_INVALID', 'RUN-07 requires six independent namespaced TEST_ONLY receipts before either mix.');

        // The workflow requires an existing open shift and authenticated
        // temporary Admin approval for each mix; no shift is opened here.
        const sourceMix = await mixThroughVisibleUi(processPage, { scenario, formula: scenario.source,
          recipe: prepared.sourceRecipe, containerQr: containerBatch.tokens[0].code, approver,
          actorUserId: Number(prepared.supervisorMe.userId), sessionId: Number(prepared.session.id), journal });
        if (sourceMix.status !== 'ACTIVA') fail('RUN07_SOURCE_QUEUE_NOT_ACTIVE', 'The first visible RUN-07 mix did not become the active EXT-02 queue.');
        const sourceInitialBalance = await apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`);
        if (Number(sourceInitialBalance.batch_size_kg) !== 250 || Number(sourceInitialBalance.remaining_mixture_kg) !== 250 ||
            Number(sourceInitialBalance.good_output_kg) !== 0 || Number(sourceInitialBalance.total_scrap_kg) !== 0) {
          fail('RUN07_SOURCE_INITIAL_BALANCE_INVALID', 'Fresh source mix did not read back as an untouched 250 kg container before PTI ingress.');
        }

        const targetMix = await mixThroughVisibleUi(processPage, { scenario, formula: scenario.target,
          recipe: prepared.targetRecipe, containerQr: containerBatch.tokens[1].code, approver,
          actorUserId: Number(prepared.supervisorMe.userId), sessionId: Number(prepared.session.id), journal });
        if (targetMix.status !== 'EN_ESPERA') fail('RUN07_TARGET_FIFO_STATUS_INVALID', 'The second visible RUN-07 mix did not remain first-in-waiting behind source A.');
        const waitingQueues = records(await apiGet(processPage, '/api/extrusion/queue'));
        const waitingGroup = waitingQueues.find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
        if (Number(waitingGroup?.active?.id) !== Number(sourceMix.row.id) || waitingGroup?.waiting?.length !== 1 ||
            Number(waitingGroup.waiting[0].id) !== Number(targetMix.row.id)) {
          fail('RUN07_FIFO_READBACK_INVALID', 'EXT-02 queue GET did not prove source A active and target B next in FIFO order.');
        }

        // Create two isolated 100-piece racks through the visible rack form,
        // then persist a synthetic PTI ingress through the existing UI route.
        await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
        await expect(processPage.getByText(scenario.source.ptiCode, { exact: false })).toBeVisible();
        await processPage.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
        await processPage.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill(String(scenario.syntheticMeasurementContract.sourceProduction.pieces));
        const ingress = await registerSourceProductionThroughUi(processPage, { scenario, sourceQueue: sourceMix.row,
          rackQrCodes: rackBatch.tokens.map((row) => row.code), journal });
        run07.assertPreActionBalances({ source: ingress.balance,
          target: await apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[1].code)}`) },
        run07.sealBinding({
          format: run07.BINDING_FORMAT, formatVersion: run07.BINDING_VERSION, runId: 'RUN-07', status: 'SEALED',
          testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', executionKey: scenario.executionKey,
          namespace: scenario.fixtureNamespace, fixtureNamespace: scenario.fixtureNamespace, fixtureId: scenario.fixtureNamespace,
          chainFileSha256: chain.fileSha256,
          target: { ...prepared.target, instanceId: expectedInstanceId },
          baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
            operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
            fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
          fixtureReferences: { materialIds: scenario.references.materialIds.map(Number) },
          references: { shiftSessionId: Number(prepared.session.id), extruderId: Number(scenario.extruderId),
            initialFormula: { id: Number(scenario.source.formulaId), ptiProductId: Number(scenario.source.ptiProductId), code: scenario.source.formulaCode,
              ptiCode: scenario.source.ptiCode, color: scenario.source.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true,
              compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
            targetFormula: { id: Number(scenario.target.formulaId), ptiProductId: Number(scenario.target.ptiProductId), code: scenario.target.formulaCode,
              ptiCode: scenario.target.ptiCode, color: scenario.target.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true,
              compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
            activeQueue: { id: Number(sourceMix.row.id), formulaId: Number(sourceMix.row.formula_id), qr: containerBatch.tokens[0].code,
              status: sourceMix.row.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
              qrCodeId: Number(containerBatch.tokens[0].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code,
              qrBatchNotes: containerBatch.batch.notes },
            waitingQueue: { id: Number(targetMix.row.id), formulaId: Number(targetMix.row.formula_id), qr: containerBatch.tokens[1].code,
              status: targetMix.row.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
              qrCodeId: Number(containerBatch.tokens[1].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code,
              qrBatchNotes: containerBatch.batch.notes },
          },
          changeover: { sourceSnapshotVerified: true, sourceProduction: scenario.syntheticMeasurementContract.sourceProduction,
            measurements: { provenance: scenario.syntheticMeasurementContract.provenance, scaleReference: scenario.syntheticMeasurementContract.scaleReference,
              measuredAt: scenario.syntheticMeasurementContract.measuredAt, purgeWeightKg: scenario.syntheticMeasurementContract.purgeWeightKg,
              purgePercentage: scenario.syntheticMeasurementContract.purgePercentage,
              purgePercentageDenominatorKg: scenario.syntheticMeasurementContract.purgePercentageDenominatorKg,
              remnantWeightKg: scenario.syntheticMeasurementContract.remnantWeightKg,
              activeRemainderKg: scenario.syntheticMeasurementContract.activeRemainderKg,
              remainingMixDisposition: scenario.syntheticMeasurementContract.remainingMixDisposition },
            massBalance: { inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40, reconciled: true } },
        }),
        { baseline: { operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
            fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
          historical: { totalMasterRows: 187, globalMasterDataSha256: run07.HISTORICAL_BASELINE_SHA256 } });

        const [liveSourceBalance, liveTargetBalance, latestQueues, latestQrBatches] = await Promise.all([
          apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`),
          apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[1].code)}`),
          apiGet(processPage, '/api/extrusion/queue'),
          apiGet(processPage, '/api/qr/batches?limit=500'),
        ]);
        const verified = provisioner.assertProvisionedReadbacks({ target: prepared.target, chain,
          session: prepared.session, supervisor: prepared.supervisorMe, queueGroups: records(latestQueues), qrBatches: records(latestQrBatches),
          sourceMassBalance: liveSourceBalance, targetMassBalance: liveTargetBalance, expectedInstanceId });
        run07.assertPreActionBalances({ source: liveSourceBalance, target: liveTargetBalance },
          run07.sealBinding({
            format: run07.BINDING_FORMAT, formatVersion: run07.BINDING_VERSION, runId: 'RUN-07', status: 'SEALED',
            testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', executionKey: scenario.executionKey,
            namespace: scenario.fixtureNamespace, fixtureNamespace: scenario.fixtureNamespace, fixtureId: scenario.fixtureNamespace,
            chainFileSha256: chain.fileSha256, target: { ...prepared.target, instanceId: expectedInstanceId },
            baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
              operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
              fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
            fixtureReferences: { materialIds: scenario.references.materialIds.map(Number) },
            references: { shiftSessionId: Number(prepared.session.id), extruderId: Number(scenario.extruderId),
              initialFormula: { id: Number(scenario.source.formulaId), ptiProductId: Number(scenario.source.ptiProductId), code: scenario.source.formulaCode,
                ptiCode: scenario.source.ptiCode, color: scenario.source.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true, compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
              targetFormula: { id: Number(scenario.target.formulaId), ptiProductId: Number(scenario.target.ptiProductId), code: scenario.target.formulaCode,
                ptiCode: scenario.target.ptiCode, color: scenario.target.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true, compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
              activeQueue: { id: Number(verified.pair.source.id), formulaId: Number(verified.pair.source.formula_id), qr: containerBatch.tokens[0].code,
                status: verified.pair.source.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
                qrCodeId: Number(containerBatch.tokens[0].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code, qrBatchNotes: containerBatch.batch.notes },
              waitingQueue: { id: Number(verified.pair.target.id), formulaId: Number(verified.pair.target.formula_id), qr: containerBatch.tokens[1].code,
                status: verified.pair.target.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
                qrCodeId: Number(containerBatch.tokens[1].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code, qrBatchNotes: containerBatch.batch.notes },
            },
            changeover: { sourceSnapshotVerified: true, sourceProduction: scenario.syntheticMeasurementContract.sourceProduction,
              measurements: { provenance: scenario.syntheticMeasurementContract.provenance, scaleReference: scenario.syntheticMeasurementContract.scaleReference,
                measuredAt: scenario.syntheticMeasurementContract.measuredAt, purgeWeightKg: scenario.syntheticMeasurementContract.purgeWeightKg,
                purgePercentage: scenario.syntheticMeasurementContract.purgePercentage, purgePercentageDenominatorKg: scenario.syntheticMeasurementContract.purgePercentageDenominatorKg,
                remnantWeightKg: scenario.syntheticMeasurementContract.remnantWeightKg, activeRemainderKg: scenario.syntheticMeasurementContract.activeRemainderKg,
                remainingMixDisposition: scenario.syntheticMeasurementContract.remainingMixDisposition },
              massBalance: { inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40, reconciled: true } },
          }),
        );

        const binding = provisioner.buildBinding({ verified, chain });
        const destination = provisioner.assertBindingDestination({ storeDirectory: STORE, candidateFile: BINDING_FILE, workspaceRoot: WORKSPACE_ROOT });
        const bindingSha256 = provisioner.writeBindingOnce(destination, binding);
        const finalChain = extensionV3.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId });
        if (finalChain.fileSha256 !== chain.fileSha256 || finalChain.chainVersion !== 3) fail('RUN07_V3_CHAIN_CHANGED', 'Protected v3 extension changed during UI fixture preparation.');
        await industrialGlobalSetup();
        journal({ event: 'RUN07_PREPARED_AND_BOUND', bindingFile: path.basename(BINDING_FILE), bindingSha256,
          sourceQueueId: Number(verified.pair.source.id), targetQueueId: Number(verified.pair.target.id),
          sourceRemainingKg: Number(liveSourceBalance.remaining_mixture_kg), targetRemainingKg: Number(liveTargetBalance.remaining_mixture_kg),
          guardsAfter: 60, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 });
        await testInfo.attach('run07-preparation-summary.v3.json', { body: Buffer.from(JSON.stringify({
          status: 'PREPARED_BINDING_SEALED', target: { database: prepared.target.database, host: prepared.target.host, port: prepared.target.port, instanceId: expectedInstanceId },
          extensionFileSha256: chain.fileSha256, bindingFileSha256: bindingSha256, journalFile: path.basename(journalFile),
          run07Namespace: scenario.fixtureNamespace, shiftSessionId: Number(prepared.session.id),
          qrBatches: { materials: Number(materialBatch.batch.id), containers: Number(containerBatch.batch.id), racks: Number(rackBatch.batch.id) },
          receipts: receiptRefs.map((row) => ({ materialId: row.materialId, lotId: Number(row.lot.id), quantityKg: row.quantity, unitId: row.unitId })),
          queues: { source: { id: Number(verified.pair.source.id), qr: verified.pair.source.consumption_order_qr_id, status: verified.pair.source.status },
            target: { id: Number(verified.pair.target.id), qr: verified.pair.target.consumption_order_qr_id, status: verified.pair.target.status } },
          sourceMassBalance: liveSourceBalance, targetMassBalance: liveTargetBalance,
          sourceProduction: { productionEntryIds: ingress.productionEntries.map((row) => Number(row.id)), rackIds: ingress.racks.map((row) => Number(row.id)),
            totalNetKg: Number(liveSourceBalance.good_output_kg), totalEstimatedScrapKg: Number(liveSourceBalance.total_scrap_kg),
            remainingKg: Number(liveSourceBalance.remaining_mixture_kg), scrapId: Number(ingress.scrap.id), physicalEvidence: false },
          guards: { before: 60, after: 60 }, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256,
        }, null, 2)), contentType: 'application/json' });
        run07.assertBinding(binding, expectedInstanceId, chain);
      } finally {
        await adminContext.close();
        await processContext.close();
        await stockContext.close();
      }
    } finally {
      releaseWriteLock();
    }
  });
});

module.exports = { buildRecipe, mapReceiptQuantities, assertAuthMe, assertQrNamespaceFresh };
