 'use strict';
// Adapted from the reviewed RUN-07 visible UI flow. No database access.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, parseCredentialAssignments, readField, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { parseWarehouseObserverCredential } = require('./warehouse-observer.cjs');
const { loadWarehouseAdminCredentials } = require('./run11-visible-runner.v2.cjs');
const { loadMixApprover: loadSealedMixApprover, assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-api.v1.cjs');
const { previewIndustrialQr } = require('./industrial-qr-preview.v1.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const ACTOR_FILE = path.join(STORE, 'industrial-accounts.env');
const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const WORKSPACE_ROOT = path.resolve(__dirname, '../..');
const OPERATION_LOCK_FILE = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function responseData(body) { return body?.data?.data ?? body?.data ?? body; }
function records(payload) { const value = responseData(payload); if (Array.isArray(value)) return value; for (const key of ['items','rows','records','tokens','lotes']) if (Array.isArray(value?.[key])) return value[key]; return []; }
function roundKg(value) { return Number(Number(value).toFixed(3)); }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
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
    fail('RUN06_PROTECTED_INPUT_UNAVAILABLE', `${label} is unavailable or outside the protected local TraceFlow store.`);
  }
}

function assertProtectedStore() {
  if (path.win32.normalize(LOCAL).toLowerCase() !== path.win32.normalize(REQUIRED_LOCAL_APP_DATA).toLowerCase()) {
    fail('RUN06_PROTECTED_STORE_ROOT_MISMATCH', 'RUN-06 requires the authorized user LOCALAPPDATA root; no UI operation was attempted.');
  }
  const realStore = fs.realpathSync(STORE);
  if (!isInside(fs.realpathSync(LOCAL), realStore) || isInside(fs.realpathSync(WORKSPACE_ROOT), realStore)) {
    fail('RUN06_PROTECTED_STORE_INVALID', 'RUN-06 evidence store is not a protected path outside the repository.');
  }
}

function loadActor(role, area) {
  if (role === 'ADMIN_ALM' && area === 'ALMACEN') return loadWarehouseAdminCredentials(STORE);
  if (role === 'SUPERVISOR_EXTRUSION' && area === 'EXTRUSION' && process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16') {
    assertProtectedStore();
    const { readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
    const source = protectedRead(path.join(STORE, 'run16-handoff-supervisor.env'), STORE, 'Protected RUN-16 incoming supervisor');
    const fields = parseCredentialAssignments(source);
    const instance = /^DB_TEST_INSTANCE_ID\s*=\s*([a-f0-9-]{36})\s*$/im.exec(source)?.[1];
    const purpose = /^ACCOUNT_PURPOSE\s*=\s*TEST_ONLY_RUN16_INCOMING_SUPERVISOR\s*$/im.test(source);
    const account = { username: fields.get('QA_USERNAME'), password: fields.get('QA_PASSWORD'),
      role: roleCode(fields.get('QA_ROLE')), area: areaCode(fields.get('QA_AREA')) };
    if (!purpose || instance !== readIndustrialExpectedInstanceId(LOCAL) || account.username !== 'qa_run16_supervisor_extrusion_incoming' ||
        !account.password || account.password.length < 32 || account.role !== role || account.area !== area) {
      fail('RUN06_INCOMING_SUPERVISOR_INVALID', 'Protected TEST_ONLY incoming supervisor does not match the authorized instance and role.');
    }
    return account;
  }
  const source = protectedRead(ACTOR_FILE, STORE, 'Protected TEST_ONLY industrial actor credentials');
  if (role === 'SUP_ALM' && area === 'ALMACEN') return parseWarehouseObserverCredential(source);
  const matches = parseProfileAccounts(source).filter((account) => roleCode(account.role) === role && areaCode(account.area) === area &&
    /^qa_release_/i.test(account.username || '') && account.password);
  if (matches.length !== 1) fail('RUN06_ACTOR_AMBIGUOUS', `Protected TEST_ONLY actor ${role}/${area} is missing or ambiguous; no UI operation was attempted.`);
  return matches[0];
}

function loadMixApprover() { return loadSealedMixApprover(LOCAL); }

function acquireWriteLock() {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let fd;
  try { fd = fs.openSync(OPERATION_LOCK_FILE, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('RUN06_WRITE_LOCK_HELD', 'Another industrial QA writer holds the serialization lease; no RUN-06 UI action was attempted.');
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
  if (fs.existsSync(file)) fail('RUN06_PREP_JOURNAL_EXISTS', 'RUN-06 preparation journal already exists; duplicate UI setup is refused.');
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(initialEvent)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error.code === 'EEXIST') fail('RUN06_PREP_JOURNAL_EXISTS', 'RUN-06 preparation journal already exists; duplicate UI setup is refused.');
    throw error;
  }
  const real = fs.realpathSync(file);
  if (!isInside(root, real) || isInside(fs.realpathSync(WORKSPACE_ROOT), real) || !fs.lstatSync(file).isFile()) {
    fail('RUN06_PREP_JOURNAL_PATH_INVALID', 'RUN-06 preparation evidence was not created in the protected local store.');
  }
  return (event) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(file))) {
      fail('RUN06_PREP_JOURNAL_PATH_INVALID', 'RUN-06 append-only journal changed path or file type.');
    }
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
    const appendFd = fs.openSync(file, 'a');
    try { fs.fsyncSync(appendFd); } finally { fs.closeSync(appendFd); }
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
  if (response.status() !== 200) fail('RUN06_LOGIN_FAILED', `Protected ${expectedRole} login returned HTTP ${response.status()}; credentials were not exposed.`);
  const body = responseData(await response.json().catch(() => null));
  const user = body?.user || body?.data?.user;
  if (!user || roleCode(user.role?.code || user.role?.name || user.role) !== expectedRole || areaCode(user.area?.code || user.role?.area?.code) !== expectedArea) {
    fail('RUN06_LOGIN_IDENTITY_MISMATCH', `Visible login did not confirm the protected ${expectedRole}/${expectedArea} actor.`);
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

async function apiGet(page, pathname) {
  const url = new URL(pathname, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/')) fail('RUN06_GET_SCOPE_INVALID', 'RUN-06 readback GET escaped the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) {
    fail('RUN06_READBACK_HTTP_FAILED', `Authenticated GET ${url.pathname} failed with HTTP ${result.status}.`);
  }
  return url.pathname.startsWith('/api/traceability/scan/') ? result.body?.message : responseData(result.body);
}

function assertAuthMe(current, expectedRole, expectedArea, permissionsAll) {
  const role = roleCode(current?.role?.code || current?.role?.name || current?.role);
  const area = areaCode(current?.area?.code || current?.role?.area?.code);
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const missing = permissionsAll.filter((permission) => !permissions.includes(permission.toLowerCase()));
  if (role !== expectedRole || area !== expectedArea || !Number(current?.id) || !Number(current?.area?.id) || missing.length) {
    fail('RUN06_EFFECTIVE_PERMISSION_MISSING', `Live /api/auth/me did not prove ${expectedRole}/${expectedArea} and the required effective permissions (${missing.join(', ') || 'identity'}).`);
  }
  return Object.freeze({ userId: Number(current.id), areaId: Number(current.area.id), role, area, permissions });
}

async function performUiWrite(page, { pathname, action, validatePayload, validateRequest, label, method = 'POST' } = {}) {
  const expected = new URL(pathname, API);
  if (expected.origin !== API || !expected.pathname.startsWith('/api/')) fail('RUN06_UI_WRITE_SCOPE_INVALID', 'Every RUN-06 mutation must remain on the authorized loopback API.');
  let dispatchCount = 0;
  let observedPayload = null;
  let gateError = null;
  const routePattern = `**${expected.pathname}`;
  const routeGate = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== API || url.pathname !== expected.pathname || request.method() !== method) return route.continue();
    dispatchCount += 1;
    try {
      if (dispatchCount !== 1) fail('RUN06_UI_WRITE_COUNT_INVALID', 'A duplicate visible mutation was blocked before dispatch.');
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
      return url.origin === API && url.pathname === expected.pathname && response.request().method() === method;
    }, { timeout: 30000 });
    await action();
    let response;
    try { response = await responsePromise; }
    catch (error) {
      if (gateError) throw gateError;
      throw new Error(`Visible ${label || 'RUN-06'} POST outcome is unknown; it was not retried (${expected.pathname}).`);
    }
    if (dispatchCount !== 1) fail('RUN06_UI_WRITE_COUNT_INVALID', `Visible ${label || 'RUN-06'} expected one POST but observed ${dispatchCount}.`);
    if (!response.ok()) fail('RUN06_UI_WRITE_REJECTED', `Visible ${label || 'RUN-06'} POST returned HTTP ${response.status()}; no retry was attempted.`);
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
        fail('RUN06_TEMP_APPROVAL_REQUEST_MISMATCH', 'The visible Admin/Superadmin approval POST did not use the single protected approver account for this distinct supervisor actor.');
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
      fail('RUN06_TEMP_APPROVAL_REJECTED', `The genuine temporary approval route returned HTTP ${response.status()} after ${dispatchCount} dispatch(es); no retry was attempted.`);
    }
    const approval = responseData(await response.json().catch(() => null));
    const role = roleCode(approval?.approver?.role);
    if (!approval?.token || !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(role)) {
      fail('RUN06_TEMP_APPROVAL_IDENTITY_INVALID', 'The temporary approval endpoint did not confirm an authorized global Admin/Superadmin identity.');
    }
    approverIdentity = Object.freeze({ role, name: String(approval.approver?.name || '') });
    return approverIdentity;
  } finally {
    await page.unroute(routePattern, gate).catch(() => {});
  }
}

async function createQrBatchThroughApi(warehousePage, { area, quantity, namespace, label, journal, qrReadPage, runId = 'RUN-06' } = {}) {
  return createIndustrialQrBatch({ warehousePage, processPage: qrReadPage, area, quantity,
    namespace, runId, label, journal });
}

function findExact(rows, predicate, code, message) {
  const matches = (Array.isArray(rows) ? rows : []).filter(predicate);
  if (matches.length !== 1) fail(code, message);
  return matches[0];
}

function buildRecipe(detail, scenarioFormula, materialIds) {
  if (Number(detail?.id) !== Number(scenarioFormula.formulaId) || detail?.code !== scenarioFormula.formulaCode ||
      detail?.is_active !== true || Number(detail?.batch_size_kg) !== 500 || !Array.isArray(detail?.items) || detail.items.length !== 6) {
    fail('RUN06_FORMULA_DETAIL_MISMATCH', `Live formula detail differs from the sealed RUN-06 formula ${scenarioFormula.formulaCode}.`);
  }
  const allowedMaterialIds = new Set(materialIds.map(Number));
  const items = detail.items.map((item) => {
    const materialId = Number(item.material_id || item.material?.id);
    const quantity = Number(item.required_quantity);
    const eligibleIds = (item.allowed_material_ids || [materialId]).map(Number);
    if (!allowedMaterialIds.has(materialId) || eligibleIds.length !== 1 || eligibleIds[0] !== materialId ||
        !Number.isFinite(quantity) || quantity <= 0 || normalized(item.unit || item.ingredient_unit || 'KG') !== 'KG') {
      fail('RUN06_FORMULA_INGREDIENT_CONTRACT_INVALID', 'RUN-06 recipes must use only the six sealed dedicated TEST_ONLY materials in KG with backend-reported required quantities.');
    }
    return Object.freeze({ ingredientId: Number(item.id), materialId, quantity: roundKg(quantity), item });
  });
  if (new Set(items.map((item) => item.materialId)).size !== 6 || Math.abs(items.reduce((sum, item) => sum + item.quantity, 0) - 500) > 0.005) {
    fail('RUN06_FORMULA_MASS_BALANCE_INVALID', 'Each sealed RUN-06 formula must contain six distinct ingredients totaling exactly 500 kg according to the application readback.');
  }
  return Object.freeze({ detail, items: Object.freeze(items) });
}

function mapReceiptQuantities(sourceRecipe, targetRecipe) {
  const totals = new Map();
  for (const row of [...sourceRecipe.items, ...targetRecipe.items]) {
    totals.set(row.materialId, roundKg((totals.get(row.materialId) || 0) + row.quantity));
  }
  if (totals.size !== 6 || [...totals.values()].some((amount) => !(amount > 0))) {
    fail('RUN06_RECEIPT_QUANTITY_CONTRACT_INVALID', 'The two sealed recipes must resolve to one positive combined TEST_ONLY receipt amount for each of the six materials.');
  }
  return totals;
}

async function preflightMaterialReceivability(adminPage, scenario, stockPage, chain, qrReadPage) {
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
    'RUN06_TEST_LOCATION_UNAVAILABLE', 'The named active TEST_ONLY receiving location is unavailable; no receipt was started.');
  const area = findExact(records(areasPayload), (row) => normalized(row.code) === 'ALMACEN' && row.is_active === true,
    'RUN06_WAREHOUSE_AREA_UNAVAILABLE', 'The active Almacén area needed for QR and receipt readbacks is unavailable.');
  if (Number(receivingLocation.area_id ?? receivingLocation.area?.id) !== Number(area.id)) {
    fail('RUN06_TEST_LOCATION_AREA_MISMATCH', 'The named TEST_ONLY receiving location is not in the active Almacén area.');
  }
  const materials = [];
  for (const materialId of scenario.references.materialIds.map(Number)) {
    const material = findExact(materialRows, (row) => Number(row.id) === materialId,
      'RUN06_MATERIAL_NOT_UNIQUE', 'A sealed RUN-06 material ID is not unique in the live application catalog.');
    const baseUnitId = Number(material.base_unit_id || material.base_unit?.id);
    const unit = findExact(units, (row) => Number(row.id) === baseUnitId && normalized(row.code) === 'KG' && row.is_active === true,
      'RUN06_MATERIAL_UNIT_MISMATCH', `Material ${materialId} does not resolve to an active KG base unit using its persisted base_unit_id.`);
    const evidence = chain?.document?.extensionEvidence;
    const index = evidence?.insertedRecordIds?.materialIds?.map(Number).indexOf(materialId);
    const sealed = evidence?.fixtureCatalog?.materials?.[index];
    if (!sealed || material.is_active !== true || !String(sealed.internal_code || '').includes('TEST-ONLY') ||
        material.internal_code !== sealed.internal_code || material.name !== sealed.name || material.description !== sealed.description ||
        !String(material.description || '').includes(scenario.materialNamespace || scenario.fixtureNamespace)) {
      fail('RUN06_MATERIAL_PROVENANCE_MISMATCH', `Material ${materialId} is not an active, namespaced TEST_ONLY fixture.`);
    }
    const [lotsPayload, inventoryPayload] = await Promise.all([
      apiGet(stockPage, `/api/warehouse/inventory/${materialId}/lotes`),
      apiGet(stockPage, `/api/warehouse/inventory?material_id=${materialId}`),
    ]);
    const lots = records(lotsPayload);
    const inventory = records(inventoryPayload).find((row) => Number(row.material_id || row.material?.id) === materialId);
    const quantity = Number(inventory?.available_quantity ?? inventory?.amount ?? 0);
    if (lots.some((row) => row.is_active === true && Number(row.available_amount) > 0) || quantity !== 0) {
      fail('RUN06_MATERIAL_STOCK_NOT_EMPTY', `Dedicated material ${materialId} already has stock; RUN-06 will not consume or reuse an existing lot.`);
    }
    materials.push(Object.freeze({ material, unit, lots, inventoryKg: quantity }));
  }
  if (records(batchesPayload).some((batch) => String(batch.notes || '').includes(scenario.fixtureNamespace) && String(batch.notes || '').includes(scenario.runId || 'RUN-06'))) {
    fail('RUN06_NAMESPACE_ALREADY_USED', 'The exact RUN-06 namespace already appears in QR batches; duplicate setup is refused.');
  }
  return Object.freeze({ materials: Object.freeze(materials), receivingLocation, area });
}

async function receiveMaterialThroughUi(adminPage, { namespace, material, unit, location, qrCode, batch, token, quantity, receiptIndex, journal, stockPage, runId = 'RUN-06' } = {}) {
  const folio = receiptFolio(namespace, runId, receiptIndex);
  if (normalized(token?.code) !== normalized(qrCode)) fail('RECEIPT_QR_BINDING_INVALID', 'The exact issued QR token is required.');
  const scanPayload = await previewIndustrialQr({ page: adminPage, runId, namespace, batch, token });
  await adminPage.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(scanPayload)}`, { waitUntil: 'domcontentloaded' });
  await expect(adminPage.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await adminPage.getByText('Buscar por código o nombre...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  // SearchSelect renders an optional category prefix followed by code and name.
  const categoryPrefix = material.category?.code ? `${material.category.code} ` : '';
  const materialCode = material.internal_code || material.material_code?.code || '';
  const materialOption = adminPage.getByText(`${categoryPrefix}${materialCode} - ${material.name}`, { exact: true });
  await expect(materialOption).toHaveCount(1);
  await materialOption.click();
  await adminPage.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await adminPage.getByText('Seleccionar localidad...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await adminPage.getByText(`${location.code} - ${location.name}`, { exact: true }).click();
  await adminPage.getByPlaceholder('Ej. 1000').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 25').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 12.50').fill('0');
  await adminPage.getByPlaceholder('Ej. Empaque dañado').fill(`${namespace}; TEST_ONLY ${runId} synthetic material receipt ${receiptIndex}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RECEIPT', materialId: Number(material.id), qrCode, quantity, folio });
  const result = await performUiWrite(adminPage, {
    pathname: '/api/reception', label: `RUN-06 receipt ${receiptIndex}`,
    validatePayload: (payload) => {
      if (normalized(payload?.qr_code_value) !== normalized(qrCode) || Number(payload?.material_id) !== Number(material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(unit.id) ||
          Number(payload?.quantity) !== Number(quantity) || Number(payload?.presentation_quantity) !== Number(quantity) ||
          normalized(payload?.presentation_unit) !== 'KG' || Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== folio || !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN06_RECEIPT_REQUEST_MISMATCH', 'Visible receipt differs from the exact namespaced material, live KG base unit, zero-cost, and TEST_ONLY quantity contract.');
      }
    },
    action: () => adminPage.getByRole('button', { name: 'Guardar Material', exact: true }).click(),
  });
  await expect(adminPage.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const lotRows = records(await apiGet(stockPage, `/api/warehouse/inventory/${material.id}/lotes`));
  const lot = findExact(lotRows, (row) => String(row.folio || '') === folio &&
    normalized(row.qr_code?.qr_code || row.qr_code?.industrialCode) === normalized(qrCode),
  'RUN06_RECEIPT_LOT_READBACK_MISSING', `Persisted application readback did not find the exact RUN-06 receipt lot ${receiptIndex}.`);
  if (!require('./industrial-receipt-lot-contract.v1.cjs').matchesReceiptLot({ lot, material, unit, quantity })) {
    fail('RUN06_RECEIPT_LOT_READBACK_MISMATCH', `RUN-06 receipt lot ${receiptIndex} differs from its exact TEST_ONLY material, unit, QR or quantity.`);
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

async function scanContainersThroughVisibleUi(page, codes) {
  if (codes.length === 1) return scanContainerThroughVisibleUi(page, codes[0]);
  const container = page.getByRole('region', { name: 'Identificación de contenedores de mezcla' });
  for (const [index, code] of codes.entries()) {
    await container.getByRole('button', { name: /Escanear|Cambiar/ }).nth(index).click();
    await fillManualScanner(page, code);
    await expect(container.getByText(code, { exact: true })).toBeVisible();
  }
}

async function collectMixInputs(processPage, recipe) {
  const inputs = [];
  for (const [index, row] of recipe.items.entries()) {
    const fifo = (Array.isArray(row.item.fifo_qrs) ? row.item.fifo_qrs : []).filter((candidate) =>
      Number(candidate.material_id || row.materialId) === row.materialId &&
      Number(candidate.amount || candidate.available_amount) >= row.quantity &&
      String(candidate.qr_code || candidate.qr || '').trim());
    if (!row.item.all_materials_available && row.item.all_materials_available !== undefined) {
      fail('RUN06_MIX_INPUT_NOT_AVAILABLE', `Backend formula detail reports material ${row.materialId} unavailable; no mix was submitted.`);
    }
    if (!fifo.length) fail('RUN06_MIX_FIFO_QR_MISSING', `Backend formula detail has no single FIFO QR with ${row.quantity} kg for material ${row.materialId}.`);
    const chosen = fifo[0];
    const qr = String(chosen.qr_code || chosen.qr).trim();
    const amount = roundKg(chosen.amount || chosen.available_amount);
    const button = processPage.getByRole('button', { name: /^(Escanear costal\/WIP|Agregar WIP)$/ }).nth(index);
    await button.click();
    await fillManualScanner(processPage, qr);
    await expect(processPage.getByText(/QR Hijo Validado con Éxito/)).toBeVisible();
    const quantityField = processPage.getByPlaceholder('0.00').last();
    await quantityField.fill(String(row.quantity));
    await processPage.getByRole('button', { name: 'Confirmar Dosificación', exact: true }).click();
    inputs.push(Object.freeze({ qr_code: qr, quantity: row.quantity, material_id: row.materialId, sourceAvailableKg: amount }));
  }
  return Object.freeze(inputs);
}

async function mixThroughVisibleUi(processPage, { scenario, formula, recipe, containerQr, containerQrCodes, approver, actorUserId, sessionId, journal, runId = 'RUN-06', expectedMaterialQrCodes } = {}) {
  const namespace = scenario.fixtureNamespace;
  const containers = containerQrCodes || [containerQr];
  if (!containers.length || containers.length > 10 || containers.some(code => !String(code || '').trim()) ||
      new Set(containers.map(normalized)).size !== containers.length) fail('MIX_CONTAINER_SCOPE_INVALID', 'Distinct run-bound container QR codes are required.');
  const preDetails = await apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(formula.formulaId)}`);
  const currentRecipe = buildRecipe(preDetails, formula, scenario.references.materialIds);
  if (currentRecipe.items.some((item) => !item.item.fifo_qrs?.length)) {
    fail('RUN06_MIX_FIFO_EMPTY', 'Current backend WIP details contain no active FIFO QRs; the mix was not started.');
  }
  await processPage.goto(`${UI}/production/mixing`, { waitUntil: 'domcontentloaded' });
  await processPage.getByRole('button', { name: 'Preparar Nueva Mezcla', exact: true }).click();
  await expect(processPage.getByRole('heading', { name: /preparar mezcla/i })).toBeVisible();
  const formulaSelector = processPage.locator(`select:has(option[value="${Number(formula.formulaId)}"])`).first();
  await formulaSelector.selectOption(String(Number(formula.formulaId)));
  const extruderSelector = processPage.getByText('Extrusora destino *', { exact: true }).locator('xpath=../../..').locator('select');
  await expect(extruderSelector).toHaveCount(1);
  await extruderSelector.selectOption(String(Number(scenario.extruderId)));
  await processPage.locator('summary').filter({ hasText: 'Agregar nota (opcional)' }).click();
  await processPage.getByLabel('Nota para el registro de mezcla').fill(`[TEST_ONLY ${namespace}] ${runId} ${formula.color} fixture; shift ${sessionId}`);
  for (let i = 1; i < containers.length; i++) await processPage.getByRole('button', { name: 'Aumentar cantidad de contenedores' }).click();
  await processPage.getByRole('button', { name: /Continuar a insumos/ }).click();
  await scanContainersThroughVisibleUi(processPage, containers);
  const inputs = await collectMixInputs(processPage, currentRecipe);
  if (expectedMaterialQrCodes && inputs.some(row => normalized(expectedMaterialQrCodes[row.material_id]) !== normalized(row.qr_code))) {
    fail('MIX_FIFO_SCOPE_MISMATCH', 'FIFO selected a QR outside the exact run receipt. The mix was not submitted.');
  }
  await require('./industrial-visible-toast-clear.v1.cjs').clearNonBlockingToasts(processPage);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX', runId, formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    containerQrCodes: containers, inputCount: inputs.length, inputQrCodes: inputs.map((row) => row.qr_code) });
  let approvalProof = null;
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/mix', label: `RUN-06 mix ${formula.color}`,
    validatePayload: (payload) => {
      const expectedInputs = inputs.map(({ qr_code, quantity, material_id }) => ({ qr_code: normalized(qr_code), quantity: roundKg(quantity), material_id: Number(material_id) })).sort((a, b) => a.material_id - b.material_id);
      const observedInputs = (Array.isArray(payload?.inputs) ? payload.inputs : []).map((row) => ({
        qr_code: normalized(row.qr_code), quantity: roundKg(row.quantity), material_id: Number(row.material_id),
      })).sort((a, b) => a.material_id - b.material_id);
      if (Number(payload?.formula_id) !== Number(formula.formulaId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.container_count) !== containers.length || canonicalJson(expectedInputs) !== canonicalJson(observedInputs) ||
          canonicalJson((payload?.container_qr_codes || []).map(normalized)) !== canonicalJson(containers.map(normalized)) ||
          normalized(payload?.output_color) !== normalized(formula.color) || !String(payload?.notes || '').includes(namespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN06_MIX_REQUEST_MISMATCH', `Visible mix POST differs from the exact ${formula.color} 500 kg/one-container v3 fixture contract.`);
      }
    },
    validateRequest: (request) => {
      if (!request.headers()['x-extrusion-mix-approval']) {
        fail('RUN06_MIX_APPROVAL_HEADER_MISSING', 'The real mix POST did not carry its server-issued one-use Admin/Superadmin approval.');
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
    fail('RUN06_PERSISTED_TEMP_APPROVAL_MISSING', 'The committed preparation did not persist the authentic separate Admin/Superadmin approval metadata for this supervisor actor.');
  }
  const queues = records(await apiGet(processPage, '/api/extrusion/queue'));
  const machine = queues.find((group) => Number(group?.machine?.id) === Number(scenario.extruderId));
  const all = [machine?.active, ...(machine?.waiting || []), ...(machine?.paused || [])].filter(Boolean);
  const rows = containers.map(code => {
    const matches = all.filter(queue => normalized(queue.consumption_order_qr_id) === normalized(code));
    return matches.length === 1 ? matches[0] : null;
  });
  if (rows.some(row => !row || Number(row.formula_id) !== Number(formula.formulaId) || row.formula?.code !== formula.formulaCode ||
      Number(row.shift_session_id) !== Number(sessionId) || Number(row.container_remaining_quantity_kg) !== 500 / containers.length ||
      Number(row.output_pti_product_id) !== Number(formula.ptiProductId) || normalized(row.output_pti_color) !== normalized(formula.color))) {
    fail('RUN06_MIX_QUEUE_READBACK_MISMATCH', `Persisted queue readback does not bind the exact ${formula.color} TEST_ONLY formula, PTI, session and 500 kg container.`);
  }
  const row = rows[0];
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'MIX', runId, formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    ptiProductId: Number(formula.ptiProductId), containers: rows.map(r => ({ qr: r.consumption_order_qr_id, queueId: Number(r.id), remainingKg: Number(r.container_remaining_quantity_kg) })),
    queueId: Number(row.id), status: row.status, remainingKg: Number(row.container_remaining_quantity_kg), inputCount: inputs.length,
    approval: { actorUserId: Number(persistedApproval.actor_user_id), approverUserId: Number(persistedApproval.approver_user_id),
      approverRole: String(persistedApproval.approver_role_code), approvalId: String(persistedApproval.approval_id),
      approvedAt: String(persistedApproval.approved_at) } });
  return Object.freeze({ row, rows: Object.freeze(rows), inputs, recipe: currentRecipe, status: row.status, approval: persistedApproval });
}


module.exports = { assertProtectedStore, protectedRead, loadActor, loadMixApprover, acquireWriteLock, createProtectedJournal, loginVisible, apiGet, assertAuthMe, buildRecipe, preflightMaterialReceivability, createQrBatchThroughApi, receiveMaterialThroughUi, mixThroughVisibleUi, records, performUiWrite, authorizeMixThroughVisibleUi, collectMixInputs, fillManualScanner };
