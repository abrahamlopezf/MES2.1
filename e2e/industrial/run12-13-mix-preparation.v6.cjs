'use strict';

// Visible preparation helpers for separate RUN-12 and RUN-13 TEST_ONLY mixes.
// Importing this file performs no network or filesystem operations.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { expect } = require('@playwright/test');
const { roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const industrialGlobalSetup = require('./industrial-global-setup.v6.cjs');
const { UI_ORIGIN: UI, API_ORIGIN: API } = require('./run07-production-change.provisioner.v3.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-api.v1.cjs');
const { previewIndustrialQr } = require('./industrial-qr-preview.v1.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const { scopeFor, assertOdcCaptureReady } = require('./industrial-odc-notification-proof.v1.cjs');
const { assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function responseData(body) { return body?.data?.data ?? body?.data ?? body; }
function apiResponseData(pathname, body) {
  if (pathname.startsWith('/api/traceability/scan/')) {
    if (!body?.message || typeof body.message !== 'object') fail('MIXPREP_TRACE_RESPONSE_INVALID', 'Traceability scan did not return its readback object.');
    return body.message;
  }
  return responseData(body);
}
function records(payload) {
  const value = responseData(payload);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'lotes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}
function roundKg(value) { return Number(Number(value).toFixed(3)); }

async function loginVisible(page, account, expectedRole, expectedArea) {
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(25000);
  await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponse;
  if (response.status() !== 200) fail('MIXPREP_LOGIN_FAILED', `Protected ${expectedRole} login returned HTTP ${response.status()}; credentials were not exposed.`);
  const body = responseData(await response.json().catch(() => null));
  const user = body?.user || body?.data?.user;
  if (!user || roleCode(user.role?.code || user.role?.name || user.role) !== expectedRole || areaCode(user.area?.code || user.role?.area?.code) !== expectedArea) {
    fail('MIXPREP_LOGIN_IDENTITY_MISMATCH', `Visible login did not confirm the protected ${expectedRole}/${expectedArea} actor.`);
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

async function apiGet(page, pathname) {
  const url = new URL(pathname, API);
  if (new URL(page.url()).origin !== UI || url.origin !== API || !url.pathname.startsWith('/api/')) fail('MIXPREP_GET_SCOPE_INVALID', 'Readback GET escaped the authorized loopback application.');
  const result = await page.evaluate(async (targetUrl) => {
    const { default: client } = await import('/src/api/axiosClient.js');
    try {
      const response = await client.get(targetUrl, { timeout: 15000 });
      return { status: response.status, body: response.data };
    } catch (error) {
      return { status: error?.response?.status || null, body: null };
    }
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) {
    fail('MIXPREP_READBACK_HTTP_FAILED', `Authenticated GET ${url.pathname} failed with HTTP ${result.status}.`);
  }
  return apiResponseData(url.pathname, result.body);
}

function assertAuthMe(current, expectedRole, expectedArea, permissionsAll) {
  const role = roleCode(current?.role?.code || current?.role?.name || current?.role);
  const area = areaCode(current?.area?.code || current?.role?.area?.code);
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const missing = permissionsAll.filter((permission) => !permissions.includes(permission.toLowerCase()));
  if (role !== expectedRole || area !== expectedArea || !Number(current?.id) || !Number(current?.area?.id) || missing.length) {
    fail('MIXPREP_EFFECTIVE_PERMISSION_MISSING', `Live /api/auth/me did not prove ${expectedRole}/${expectedArea} and the required effective permissions (${missing.join(', ') || 'identity'}).`);
  }
  return Object.freeze({ userId: Number(current.id), areaId: Number(current.area.id), role, area, permissions });
}

function assertGlobalQrActor(current) {
  const role = roleCode(current?.role?.code || current?.role?.name || current?.role);
  const area = areaCode(current?.area?.code || current?.role?.area?.code);
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  if (role !== 'SUPERADMIN' || area || !Number(current?.id) ||
      !['qr.generate', 'qr.create'].some((permission) => permissions.includes(permission))) {
    fail('MIXPREP_GLOBAL_QR_ACTOR_INVALID', 'The separate global QR actor must prove its identity and effective QR creation permission.');
  }
  return Object.freeze({ userId: Number(current.id), role, permissions });
}

async function performUiWrite(page, { pathname, action, validatePayload, validateRequest, label } = {}) {
  const expected = new URL(pathname, API);
  if (expected.origin !== API || !expected.pathname.startsWith('/api/')) fail('MIXPREP_UI_WRITE_SCOPE_INVALID', 'Every RUN-07 mutation must remain on the authorized loopback API.');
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
      if (dispatchCount !== 1) fail('MIXPREP_UI_WRITE_COUNT_INVALID', 'A duplicate UI write was blocked.');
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
    if (dispatchCount !== 1) fail('MIXPREP_UI_WRITE_COUNT_INVALID', `Visible ${label || 'RUN-07'} expected one POST but observed ${dispatchCount}.`);
    if (!response.ok()) fail('MIXPREP_UI_WRITE_REJECTED', `Visible ${label || 'RUN-07'} POST returned HTTP ${response.status()}; no retry was attempted.`);
    const body = responseData(await response.json().catch(() => null));
    return Object.freeze({ status: response.status(), payload: observedPayload, body, response });
  } finally {
    await page.unroute(routePattern, routeGate).catch(() => {});
  }
}

async function authorizeMixThroughVisibleUi(page, { approver, actorUserId } = {}) {
  require('./run-mix-approver.v4.cjs').assertSeparateApprover(approver, actorUserId);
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
        fail('MIXPREP_TEMP_APPROVAL_REQUEST_MISMATCH', 'The visible Admin/Superadmin approval POST did not use the single protected approver account for this distinct supervisor actor.');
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
      fail('MIXPREP_TEMP_APPROVAL_REJECTED', `The genuine temporary approval route returned HTTP ${response.status()} after ${dispatchCount} dispatch(es); no retry was attempted.`);
    }
    const approval = responseData(await response.json().catch(() => null));
    const role = roleCode(approval?.approver?.role);
    if (!approval?.token || role !== roleCode(approver.role)) {
      fail('MIXPREP_TEMP_APPROVAL_IDENTITY_INVALID', 'The temporary approval endpoint did not confirm an authorized global Admin/Superadmin identity.');
    }
    approverIdentity = Object.freeze({ role, name: String(approval.approver?.name || '') });
    return approverIdentity;
  } finally {
    await page.unroute(routePattern, gate).catch(() => {});
  }
}

async function createQrBatchForMix(warehousePage, processPage, { runId, area, quantity, namespace, label, journal }) {
  return createIndustrialQrBatch({ warehousePage, processPage, runId, area, quantity, namespace, label, journal });
}

function findExact(rows, predicate, code, message) {
  const matches = (Array.isArray(rows) ? rows : []).filter(predicate);
  if (matches.length !== 1) fail(code, message);
  return matches[0];
}

function buildRecipe(detail, scenarioFormula, materialIds) {
  if (Number(detail?.id) !== Number(scenarioFormula.formulaId) || detail?.code !== scenarioFormula.formulaCode ||
      detail?.is_active !== true || Number(detail?.batch_size_kg) !== 500 || !Array.isArray(detail?.items) || detail.items.length !== 6) {
    fail('MIXPREP_FORMULA_DETAIL_MISMATCH', `Live formula detail differs from the sealed RUN-07 formula ${scenarioFormula.formulaCode}.`);
  }
  const allowedMaterialIds = new Set(materialIds.map(Number));
  const items = detail.items.map((item) => {
    const materialId = Number(item.material_id || item.material?.id);
    const quantity = Number(item.required_quantity);
    const eligibleIds = (item.allowed_material_ids || [materialId]).map(Number);
    if (!allowedMaterialIds.has(materialId) || eligibleIds.length !== 1 || eligibleIds[0] !== materialId ||
        !Number.isFinite(quantity) || quantity <= 0 || normalized(item.unit || item.ingredient_unit || 'KG') !== 'KG') {
      fail('MIXPREP_FORMULA_INGREDIENT_CONTRACT_INVALID', 'RUN-07 recipes must use only the six sealed dedicated TEST_ONLY materials in KG with backend-reported required quantities.');
    }
    return Object.freeze({ ingredientId: Number(item.id), materialId, quantity: roundKg(quantity), item });
  });
  if (new Set(items.map((item) => item.materialId)).size !== 6 || Math.abs(items.reduce((sum, item) => sum + item.quantity, 0) - 500) > 0.005) {
    fail('MIXPREP_FORMULA_MASS_BALANCE_INVALID', 'Each sealed RUN-07 formula must contain six distinct ingredients totaling exactly 500 kg according to the application readback.');
  }
  return Object.freeze({ detail, items: Object.freeze(items) });
}

function mapReceiptQuantities(sourceRecipe, targetRecipe) {
  const totals = new Map();
  for (const row of [...sourceRecipe.items, ...targetRecipe.items]) {
    totals.set(row.materialId, roundKg((totals.get(row.materialId) || 0) + row.quantity));
  }
  if (totals.size !== 6 || [...totals.values()].some((amount) => !(amount > 0))) {
    fail('MIXPREP_RECEIPT_QUANTITY_CONTRACT_INVALID', 'The two sealed recipes must resolve to one positive combined TEST_ONLY receipt amount for each of the six materials.');
  }
  return totals;
}

const { assertSealedMaterial, resolveMixPlan } = require('./run12-13-v6-contract.cjs');

async function preflightMaterialReceivability(catalogPage, scenario, qrReadPage, stockPage, chain) {
  const [materialsPayload, locationsPayload, unitsPayload, batchesPayload, areasPayload] = await Promise.all([
    apiGet(catalogPage, '/api/materials?pageSize=10000'),
    apiGet(catalogPage, '/api/locations?pageSize=10000'),
    apiGet(catalogPage, '/api/material-units?pageSize=10000'),
    apiGet(qrReadPage, '/api/qr/batches?limit=500'),
    apiGet(qrReadPage, '/api/areas'),
  ]);
  const materialRows = records(materialsPayload);
  const units = records(unitsPayload);
  const receivingLocation = findExact(records(locationsPayload), (row) => normalized(row.code) === 'TEST_ONLY_QA_RECEIVING' && row.is_active === true,
    'MIXPREP_TEST_LOCATION_UNAVAILABLE', 'The named active TEST_ONLY receiving location is unavailable; no receipt was started.');
  const area = findExact(records(areasPayload), (row) => normalized(row.code) === 'ALMACEN' && row.is_active === true,
    'MIXPREP_WAREHOUSE_AREA_UNAVAILABLE', 'The active Almacén area needed for QR and receipt readbacks is unavailable.');
  if (Number(receivingLocation.area_id ?? receivingLocation.area?.id) !== Number(area.id)) {
    fail('MIXPREP_TEST_LOCATION_AREA_MISMATCH', 'The named TEST_ONLY receiving location is not in the active Almacén area.');
  }
  const materials = [];
  for (const materialId of scenario.references.materialIds.map(Number)) {
    const material = findExact(materialRows, (row) => Number(row.id) === materialId,
      'MIXPREP_MATERIAL_NOT_UNIQUE', 'A sealed RUN-07 material ID is not unique in the live application catalog.');
    const baseUnitId = Number(material.base_unit_id || material.base_unit?.id);
    const unit = findExact(units, (row) => Number(row.id) === baseUnitId && normalized(row.code) === 'KG' && row.is_active === true,
      'MIXPREP_MATERIAL_UNIT_MISMATCH', `Material ${materialId} does not resolve to an active KG base unit using its persisted base_unit_id.`);
    assertSealedMaterial(material, materialId, scenario, chain);
    const [lotsPayload, inventoryPayload] = await Promise.all([
      apiGet(stockPage, `/api/warehouse/inventory/${materialId}/lotes`),
      apiGet(stockPage, `/api/warehouse/inventory?material_id=${materialId}`),
    ]);
    const lots = records(lotsPayload);
    const inventory = records(inventoryPayload).find((row) => Number(row.material_id || row.material?.id) === materialId);
    const quantity = Number(inventory?.available_quantity ?? inventory?.amount ?? 0);
    if (lots.some((row) => row.is_active === true && Number(row.available_amount) > 0) || quantity !== 0) {
      fail('MIXPREP_MATERIAL_STOCK_NOT_EMPTY', `Dedicated material ${materialId} already has stock; RUN-07 will not consume or reuse an existing lot.`);
    }
    materials.push(Object.freeze({ material, unit, lots, inventoryKg: quantity }));
  }
  if (records(batchesPayload).some((batch) => String(batch.notes || '').includes(scenario.fixtureNamespace))) {
    fail('MIXPREP_NAMESPACE_ALREADY_USED', 'The exact RUN-07 namespace already appears in QR batches; duplicate setup is refused.');
  }
  return Object.freeze({ materials: Object.freeze(materials), receivingLocation, area });
}

async function receiveMaterialThroughUi(adminPage, { runId, namespace, material, unit, location, qrCode, scanPayload, quantity, receiptIndex, journal, stockPage } = {}) {
  const folio = receiptFolio(namespace, runId, receiptIndex);
  if (!String(scanPayload || '').startsWith('AGY:')) fail('MIXPREP_QR_PREVIEW_REQUIRED', 'An authorized encrypted QR preview is required.');
  await adminPage.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(scanPayload)}`, { waitUntil: 'domcontentloaded' });
  await expect(adminPage.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await adminPage.getByText('Buscar por código o nombre...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  const materialCode = material.internal_code || material.material_code?.code;
  if (!materialCode || !material.name) fail('MIXPREP_MATERIAL_LABEL_INVALID', 'The exact catalog material label is required.');
  const materialLabel = `${material.category?.code ? `${material.category.code} ` : ''}${materialCode} - ${material.name}`;
  await adminPage.getByText(materialLabel, { exact: true }).click();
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
    pathname: '/api/reception', label: `RUN-07 receipt ${receiptIndex}`,
    validatePayload: (payload) => {
      if (normalized(payload?.qr_code_value) !== normalized(qrCode) || Number(payload?.material_id) !== Number(material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(unit.id) ||
          Number(payload?.quantity) !== Number(quantity) || Number(payload?.presentation_quantity) !== Number(quantity) ||
          normalized(payload?.presentation_unit) !== 'KG' || Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== folio || !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('MIXPREP_RECEIPT_REQUEST_MISMATCH', 'Visible receipt differs from the exact namespaced material, live KG base unit, zero-cost, and TEST_ONLY quantity contract.');
      }
    },
    action: () => adminPage.getByRole('button', { name: 'Guardar Material', exact: true }).click(),
  });
  await expect(adminPage.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const lotRows = records(await apiGet(stockPage, `/api/warehouse/inventory/${material.id}/lotes`));
  const lot = findExact(lotRows, (row) => String(row.folio || '') === folio &&
    normalized(row.qr_code?.qr_code || row.qr_code?.industrialCode) === normalized(qrCode),
  'MIXPREP_RECEIPT_LOT_READBACK_MISSING', `Persisted application readback did not find the exact RUN-07 receipt lot ${receiptIndex}.`);
  if (roundKg(lot.available_amount) !== roundKg(quantity) || Number(lot.material_id) !== Number(material.id) || lot.is_active !== true ||
      Number(material.base_unit_id || material.base_unit?.id) !== Number(unit.id) ||
      normalized(lot.presentation_unit) !== 'KG' || Number(lot.presentation_quantity) !== Number(quantity)) {
    fail('MIXPREP_RECEIPT_LOT_READBACK_MISMATCH', `RUN-07 receipt lot ${receiptIndex} differs from its exact TEST_ONLY material, unit, QR or quantity.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RECEIPT', materialId: Number(material.id),
    lotId: Number(lot.id), qrCode, quantity: roundKg(lot.available_amount), unitId: Number(unit.id), folio });
  return Object.freeze({ lot, qrCode, quantity: roundKg(quantity), materialId: Number(material.id),
    internalCode: material.internal_code, unitId: Number(unit.id) });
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

async function collectMixInputs(processPage, recipe, expectedQrByMaterial) {
  const inputs = [];
  for (const [index, row] of recipe.items.entries()) {
    const fifo = (Array.isArray(row.item.fifo_qrs) ? row.item.fifo_qrs : []).filter((candidate) =>
      Number(candidate.material_id || row.materialId) === row.materialId &&
      Number(candidate.amount || candidate.available_amount) >= row.quantity &&
      String(candidate.qr_code || candidate.qr || '').trim());
    if (!row.item.all_materials_available && row.item.all_materials_available !== undefined) {
      fail('MIXPREP_MIX_INPUT_NOT_AVAILABLE', `Backend formula detail reports material ${row.materialId} unavailable; no mix was submitted.`);
    }
    if (!fifo.length) fail('MIXPREP_MIX_FIFO_QR_MISSING', `Backend formula detail has no single FIFO QR with ${row.quantity} kg for material ${row.materialId}.`);
    const chosen = fifo[0];
    if (!(expectedQrByMaterial instanceof Map) || normalized(chosen.qr_code || chosen.qr) !== normalized(expectedQrByMaterial.get(row.materialId))) {
      fail('MIXPREP_FIFO_LOT_MISMATCH', 'The first eligible FIFO lot is not the exact receipt created for this run.');
    }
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

async function mixThroughVisibleUi(processPage, { scenario, formula, containerQr, expectedQrByMaterial, approver, actorUserId, sessionId, journal } = {}) {
  const namespace = scenario.fixtureNamespace;
  const preDetails = await apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(formula.formulaId)}`);
  const currentRecipe = buildRecipe(preDetails, formula, scenario.references.materialIds);
  if (currentRecipe.items.some((item) => !item.item.fifo_qrs?.length)) {
    fail('MIXPREP_MIX_FIFO_EMPTY', 'Current backend WIP details contain no active FIFO QRs; the mix was not started.');
  }
  await processPage.goto(`${UI}/production/mixing`, { waitUntil: 'domcontentloaded' });
  await processPage.getByRole('button', { name: 'Preparar Nueva Mezcla', exact: true }).click();
  await expect(processPage.getByRole('heading', { name: /preparar mezcla/i })).toBeVisible();
  const formulaSelector = processPage.locator(`select:has(option[value="${Number(formula.formulaId)}"])`).first();
  await formulaSelector.selectOption(String(Number(formula.formulaId)));
  const extruderSelector = processPage.getByText('Extrusora destino *', { exact: true }).locator('xpath=../../..').locator('select');
  await expect(extruderSelector).toHaveCount(1);
  await extruderSelector.selectOption(String(Number(scenario.extruderId)));
  await processPage.getByText('Agregar nota (opcional)', { exact: true }).click();
  await processPage.getByLabel('Nota para el registro de mezcla').fill(`[TEST_ONLY ${namespace}] ${scenario.runId} ${formula.color} fixture; shift ${sessionId}`);
  await processPage.getByRole('button', { name: /Continuar a insumos/ }).click();
  await scanContainerThroughVisibleUi(processPage, containerQr);
  const inputs = await collectMixInputs(processPage, currentRecipe, expectedQrByMaterial);
  const requestNotes = `[TEST_ONLY ${namespace}] ${scenario.runId} ${formula.color} fixture; shift ${sessionId}`;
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
        fail('MIXPREP_MIX_REQUEST_MISMATCH', `Visible mix POST differs from the exact ${formula.color} 500 kg/one-container v6 fixture contract.`);
      }
    },
    validateRequest: (request) => {
      if (!request.headers()['x-extrusion-mix-approval']) {
        fail('MIXPREP_MIX_APPROVAL_HEADER_MISSING', 'The real mix POST did not carry its server-issued one-use Admin/Superadmin approval.');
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
      roleCode(persistedApproval.approver_role_code) !== roleCode(approver.role) ||
      String(persistedApproval.approver_username || '').trim() !== String(approver.username).trim() || !/^[a-f0-9-]{36}$/i.test(String(persistedApproval.approval_id || '')) ||
      !Number.isFinite(Date.parse(persistedApproval.approved_at))) {
    fail('MIXPREP_PERSISTED_TEMP_APPROVAL_MISSING', 'The committed preparation did not persist the authentic separate Admin/Superadmin approval metadata for this supervisor actor.');
  }
  const responseObject = result.body?.data || result.body;
  const responseQr = String(responseObject?.queue?.consumption_order_qr_id || responseObject?.consumption_order_qr_id || containerQr);
  if (normalized(responseQr) !== normalized(containerQr)) fail('MIXPREP_MIX_RESPONSE_QR_MISMATCH', 'Mix response did not bind the exact submitted container QR.');
  const queues = records(await apiGet(processPage, '/api/extrusion/queue'));
  const machine = queues.find((group) => Number(group?.machine?.id) === Number(scenario.extruderId));
  const row = [machine?.active, ...(machine?.waiting || []), ...(machine?.paused || [])].filter(Boolean)
    .find((queue) => normalized(queue.consumption_order_qr_id) === normalized(containerQr));
  if (!row || Number(row.formula_id) !== Number(formula.formulaId) || row.formula?.code !== formula.formulaCode ||
      Number(row.shift_session_id) !== Number(sessionId) || Number(row.container_remaining_quantity_kg) !== 500 ||
      Number(row.output_pti_product_id) !== Number(formula.ptiProductId) || normalized(row.output_pti_color) !== normalized(formula.color)) {
    fail('MIXPREP_MIX_QUEUE_READBACK_MISMATCH', `Persisted queue readback does not bind the exact ${formula.color} TEST_ONLY formula, PTI, session and 500 kg container.`);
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
  const entryButtons = [
    processPage.getByRole('button', { name: 'Nuevo Rack', exact: true }),
    processPage.getByRole('button', { name: 'Crear rack con QR', exact: true }),
    processPage.getByRole('button', { name: 'Registrar rack y generar QR', exact: true }),
  ];
  let addButton = null;
  for (const candidate of entryButtons) {
    if (await candidate.count() > 0 && await candidate.first().isVisible().catch(() => false)) {
      addButton = candidate.first();
      break;
    }
  }
  if (!addButton) fail('MIXPREP_RACK_ENTRY_ACTION_MISSING', 'The visible rack workspace did not expose a registration action.');
  await expect(addButton).toBeVisible();
  await addButton.click();
  const dialog = processPage.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByTitle('Escanear QR virgen para el rack', { exact: true }).click();
  await fillManualScanner(processPage, qrCode);
  await expect(dialog.getByText(qrCode, { exact: true })).toBeVisible();
  await dialog.locator('#new-rack-capacity').fill('100');
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_CREATE', qrCode, maxCapacityPieces: 100 });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/racks', label: 'TEST_ONLY rack creation',
    validatePayload: (payload) => {
      if (normalized(payload?.virgin_qr_code) !== normalized(qrCode) || Number(payload?.max_capacity) !== 100) {
        fail('MIXPREP_RACK_REQUEST_MISMATCH', 'Visible rack form did not submit the exact generated TEST_ONLY rack QR and sealed capacity.');
      }
    },
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click(),
  });
  const created = result.body?.rack || result.body;
  const racks = records(await apiGet(processPage, '/api/extrusion/racks'));
  const rack = findExact(racks, (row) => normalized(row.qr_code) === normalized(qrCode),
    'MIXPREP_RACK_READBACK_MISSING', 'The visible rack registration did not produce one exact application readback.');
  if (Number(rack.max_capacity) !== 100 || Number(rack.current_quantity) !== 0 ||
      (created?.id && Number(created.id) !== Number(rack.id))) fail('MIXPREP_RACK_READBACK_MISMATCH', 'Persisted TEST_ONLY rack differs from the exact 100-piece virgin rack contract.');
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_CREATE', qrCode, rackId: Number(rack.id),
    rackCode: String(rack.rack_code), maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity) });
  return rack;
}

async function registerSourceProductionThroughUi(processPage, { scenario, sourceQueue, rackQrCodes, journal, preexistingRackIds = [] } = {}) {
  const contract = scenario.syntheticMeasurementContract.sourceProduction;
  await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
  const toggle = processPage.locator('button[aria-controls="active-extrusion-queues"]');
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const queueButton = processPage.locator('#active-extrusion-queues').getByRole('button')
    .filter({ has: processPage.getByText(sourceQueue.consumption_order_qr_id, { exact: true }) });
  await expect(queueButton).toHaveCount(1);
  await queueButton.click();
  await expect(toggle.getByText(`Extrusora ${Number(scenario.extruderId)} · mezcla activa`, { exact: true })).toBeVisible();
  await expect(processPage.getByText(scenario.source.ptiCode, { exact: false })).toBeVisible();
  await processPage.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
  const ingressStep = processPage.locator('.extrusion-ingress-step--count');
  await ingressStep.locator('input[placeholder="0"]').fill(String(contract.pieces));
  const createdRacks = [];
  if (preexistingRackIds.length) {
    const rackReadback = records(await apiGet(processPage, '/api/extrusion/racks'));
    for (const [index, qrCode] of rackQrCodes.entries()) {
      const matching = rackReadback.filter((row) => normalized(row.qr_code) === normalized(qrCode));
      if (matching.length !== 1 || Number(matching[0].id) !== Number(preexistingRackIds[index]) ||
          Number(matching[0].current_quantity) !== 0 || Number(matching[0].max_capacity) !== Number(contract.rackCapacityPieces)) {
        fail('MIXPREP_EXISTING_RACK_READBACK_MISMATCH', 'The exact reserved TEST_ONLY rack is not empty with the sealed capacity.');
      }
      createdRacks.push(matching[0]);
    }
    await processPage.getByRole('tab', { name: /Racks en piso/ }).click();
    for (const rack of createdRacks) {
      const card = processPage.locator('#pti-panel-racks .bg-card').filter({ hasText: rack.qr_code });
      await expect(card).toHaveCount(1);
      await card.getByRole('button', { name: 'Usar este Rack', exact: true }).click();
    }
    await expect(processPage.locator('#pti-panel-ingress')).toBeVisible();
  } else {
    for (const qrCode of rackQrCodes) {
      createdRacks.push(await createRackThroughVisibleUi(processPage, { qrCode, namespace: scenario.fixtureNamespace, journal }));
    }
  }
  await assertNoForeignEligibleRacks(processPage, { sessionId: sourceQueue.shift_session_id,
    ptiProductId: scenario.source.ptiProductId, allowedIds: createdRacks.map((row) => Number(row.id)) });
  await expect(processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true })).toBeEnabled();
  await processPage.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
  if (Number(contract.estimatedScrapWeightKg) > 0) {
    const estimatedScrapField = processPage.locator('div.space-y-1')
      .filter({ has: processPage.getByText('Merma / Scrap Operativo Estimado (Kg)', { exact: true }) });
    const scrapReasonField = processPage.locator('div.space-y-1')
      .filter({ has: processPage.getByText('Motivo de Merma', { exact: true }) });
    await expect(estimatedScrapField).toHaveCount(1);
    await expect(scrapReasonField).toHaveCount(1);
    await estimatedScrapField.locator('input[type="number"]').fill(String(contract.estimatedScrapWeightKg));
    await scrapReasonField.locator('select').selectOption(contract.scrapReason);
  }
  await processPage.getByPlaceholder('Ej. natural, azul, negro').fill(String(scenario.source.color));
  await processPage.getByPlaceholder('Observaciones de empaque, lote o turno...')
    .fill(`[TEST_ONLY ${scenario.fixtureNamespace}] Estimated scrap only; synthetic rack ingress. No physical measurement asserted.`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    ptiProductId: Number(scenario.source.ptiProductId), pieces: Number(contract.pieces), netWeightKg: Number(contract.netWeightKg),
    estimatedScrapWeightKg: Number(contract.estimatedScrapWeightKg), rackQrCodes });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/rack/scan', label: 'TEST_ONLY source PTI ingress',
    validatePayload: (payload) => {
      if (Number(payload?.pti_material_id) !== Number(scenario.source.ptiProductId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.quantity) !== Number(contract.pieces) || Number(payload?.estimated_scrap_weight_kg || 0) !== Number(contract.estimatedScrapWeightKg) ||
          (Number(contract.estimatedScrapWeightKg) > 0 && (normalized(payload?.scrap_reason) !== normalized(contract.scrapReason) ||
            normalized(payload?.scrap_color) !== normalized(scenario.source.color))) || normalized(payload?.scrap_category) !== 'OPERATIVA' ||
          (payload?.rack_qr && !rackQrCodes.some((qr) => normalized(qr) === normalized(payload.rack_qr))) ||
          !String(payload?.notes || '').includes(scenario.fixtureNamespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('MIXPREP_RACK_INGRESS_REQUEST_MISMATCH', 'Visible PTI ingress differs from the sealed synthetic 200 kg + 10 kg scrap TEST_ONLY contract.');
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
      totalEntryPieces !== Number(contract.pieces) ||
      (Number(contract.estimatedScrapWeightKg) > 0 && (Number(body.scrap_logged?.estimated_weight_kg) !== Number(contract.estimatedScrapWeightKg) ||
       body.scrap_logged?.actual_weight_kg !== null))) {
    fail('MIXPREP_RACK_INGRESS_RESPONSE_MISMATCH', 'Committed ingress did not return two exact rack allocations whose production entries total 200 kg/200 pieces plus 10 kg estimated scrap.');
  }
  const [balance, queueGroups, rackRows, mixTraceability, rackTraceability] = await Promise.all([
    apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    apiGet(processPage, '/api/extrusion/queue'),
    apiGet(processPage, '/api/extrusion/racks'),
    apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    Promise.all(rackQrCodes.map((qrCode) => apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(qrCode)}`))),
  ]);
  const remainingKg = roundKg(500 - Number(contract.netWeightKg) - Number(contract.estimatedScrapWeightKg));
  if (Number(balance.batch_size_kg) !== 500 || Number(balance.good_output_kg) !== Number(contract.netWeightKg) ||
      Number(balance.total_scrap_kg) !== Number(contract.estimatedScrapWeightKg) || Number(balance.remaining_mixture_kg) !== remainingKg ||
      Number(balance.scrap_records_count) !== (Number(contract.estimatedScrapWeightKg) > 0 ? 1 : 0)) {
    fail('MIXPREP_SOURCE_PRODUCTION_BALANCE_MISMATCH', 'Persisted mass-balance readback differs from the synthetic production contract.');
  }
  const group = records(queueGroups).find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
  const active = group?.active;
  const sourceRackRows = records(rackRows).filter((row) => rackQrCodes.some((code) => normalized(row.qr_code) === normalized(code)));
  if (Number(active?.id) !== Number(sourceQueue.id) || active.status !== 'ACTIVA' ||
      Number(active.container_remaining_quantity_kg) !== remainingKg || sourceRackRows.length !== Number(contract.rackCount) ||
      sourceRackRows.reduce((sum, row) => sum + Number(row.current_quantity), 0) !== Number(contract.pieces) ||
      sourceRackRows.some((row) => Number(row.current_pti_product_id) !== Number(scenario.source.ptiProductId) ||
        Number(row.current_quantity) !== Number(contract.rackCapacityPieces) || Number(row.max_capacity) !== Number(contract.rackCapacityPieces) ||
        Number(row.custody_shift_session_id) !== Number(sourceQueue.shift_session_id)) ||
      canonicalJson(sourceRackRows.map((row) => Number(row.id)).sort((a, b) => a - b)) !== canonicalJson(createdRackIds)) {
    fail('MIXPREP_SOURCE_QUEUE_OR_RACK_READBACK_MISMATCH', 'Persisted rack custody or active source queue differs from the authorized TEST_ONLY production.');
  }
  const mixGenealogy = JSON.stringify(mixTraceability);
  if (!rackQrCodes.every((qrCode) => mixGenealogy.includes(qrCode))) {
    fail('MIXPREP_TRACEABILITY_READBACK_MISSING', 'Persisted source mixture genealogy does not include both TEST_ONLY rack QR identities.');
  }
  for (const entry of productionEntries) {
    const rack = sourceRackRows.find((row) => Number(row.id) === Number(entry.rack_id));
    const rackProof = rack && rackTraceability.find((proof) => normalized(proof?.scanned_code) === normalized(rack.qr_code));
    const event = rackProof?.traceability_events?.find((candidate) => candidate.event_type === 'PRODUCCION_EXTRUSION' &&
      candidate.entity_type === 'ExtrusionProductionEntry' && String(candidate.entity_id) === String(entry.id));
    if (!rackProof || rackProof.traceable_item?.metadata?.pti_code !== scenario.source.ptiCode ||
        String(event?.metadata?.mixture_qr || '') !== String(sourceQueue.consumption_order_qr_id)) {
      fail('MIXPREP_TRACEABILITY_READBACK_MISSING', 'A rack QR readback does not bind its persisted production entry to the source mix and exact TEST_ONLY PTI.');
    }
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    productionEntryIds: productionEntries.map((row) => Number(row.id)), scrapId: body.scrap_logged?.id ? Number(body.scrap_logged.id) : null, goodKg: Number(balance.good_output_kg),
    estimatedScrapKg: Number(balance.total_scrap_kg), remainingKg: Number(balance.remaining_mixture_kg), rackIds: sourceRackRows.map((row) => Number(row.id)) });
  return Object.freeze({ balance, active, payload: result.payload, productionEntry: body.production_entry, productionEntries: Object.freeze(productionEntries),
    scrap: body.scrap_logged, racks: Object.freeze(sourceRackRows) });
}

async function assertNoForeignEligibleRacks(page, { sessionId, ptiProductId, allowedIds = [] }) {
  const racks = records(await apiGet(page, '/api/extrusion/racks'));
  const allowed = new Set(allowedIds.map(Number));
  const foreign = racks.filter((row) => !allowed.has(Number(row.id)) &&
    (row.custody_shift_session_id == null || Number(row.custody_shift_session_id) === Number(sessionId)) &&
    (Number(row.current_quantity || 0) <= 0 || Number(row.current_pti_product_id) === Number(ptiProductId)));
  if (foreign.length) fail('MIXPREP_FOREIGN_RACK_ELIGIBLE', 'Automatic allocation could use a rack outside this run.');
}

async function assertQueueMachineEmpty(processPage, machineId) {
  const groups = records(await apiGet(processPage, '/api/extrusion/queue'));
  const group = groups.find((row) => Number(row?.machine?.id) === Number(machineId));
  if (!group || group.active || (group.waiting || []).length || (group.paused || []).length) {
    fail('MIXPREP_MACHINE_QUEUE_NOT_EMPTY', 'EXT-02 has existing active, waiting or paused work; RUN-07 will not queue behind or modify it.');
  }
  return group;
}




async function prepareMixThroughVisibleUi({ runId, chain, expectedInstanceId, adminPage, processPage, stockPage, approver, journal } = {}) {
  const scenario = resolveMixPlan(chain, runId);
  if (process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== runId || process.env.TRACEFLOW_RUN12_13_PREP_REVIEWED !== '1' ||
      typeof journal !== 'function' || !stockPage || !adminPage || !approver?.username || !approver?.password ||
      chain.document.target?.instanceId !== expectedInstanceId) {
    fail('MIXPREP_ORCHESTRATOR_GATE_REQUIRED', 'The orchestrator must supply the exclusive run lease, protected approval and durable journal.');
  }
  const lockFile = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
  const lockToken = `${process.pid}:${crypto.randomUUID()}`;
  let fd;
  try { fd = fs.openSync(lockFile, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') fail('MIXPREP_WRITE_LOCK_HELD', 'Another industrial writer holds the shared lock.');
    throw error;
  }
  try {
    fs.writeFileSync(fd, lockToken); fs.fsyncSync(fd);
    const targetResponse = await processPage.request.get(`${API}/api/health/test-target`);
    const target = assertIndustrialTargetResponse(targetResponse.status(), await targetResponse.json(), expectedInstanceId);
    await industrialGlobalSetup();
    const supervisor = assertAuthMe(await apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
    require('./run-mix-approver.v4.cjs').assertSeparateApprover(approver, supervisor.userId);
    const admin = assertAuthMe(await apiGet(adminPage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    assertWarehouseIndustrialQrActor(await apiGet(adminPage, '/api/auth/me'));
    const stockUser = await apiGet(stockPage, '/api/auth/me');
    const stockAuth = validateWarehouseObserverIdentity(200, stockUser, admin.areaId);
    if (!stockAuth.valid) fail('MIXPREP_STOCK_OBSERVER_INVALID', 'SUP_ALM did not prove effective inventory and lot read access.');
    if (new Set([supervisor.userId, admin.userId, Number(stockUser.id)]).size !== 3 || !Number(stockUser.id)) {
      fail('MIXPREP_ACTORS_NOT_DISTINCT', 'The QR, supervisor, warehouse admin and stock observer must be distinct authenticated actors.');
    }
    const session = await apiGet(processPage, '/api/extrusion/shifts/session/active');
    if (!require('./run12-13-active-supervisor.v1.cjs').ownsActiveSession(session, supervisor.userId)) {
      fail('MIXPREP_SHIFT_INVALID', 'An existing open shift owned by the authenticated supervisor is required.');
    }
    await assertQueueMachineEmpty(processPage, scenario.extruderId);
    if (runId === 'RUN-13') await assertNoForeignEligibleRacks(processPage, { sessionId: session.id, ptiProductId: scenario.source.ptiProductId });
    const materialPrep = await preflightMaterialReceivability(adminPage, scenario, processPage, stockPage, chain);
    const detail = await apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(scenario.source.formulaId)}`);
    const recipe = buildRecipe(detail, scenario.source, scenario.references.materialIds);
    const notificationScope = scopeFor({ namespace: scenario.fixtureNamespace, actorId: supervisor.userId, recipe });
    await assertOdcCaptureReady(processPage, notificationScope, expectedInstanceId);
    journal({ event: 'PREFLIGHT_VERIFIED', runId, namespace: scenario.fixtureNamespace, executionKey: scenario.executionKey,
      target: { database: target.database, instanceId: expectedInstanceId }, chainFileSha256: chain.fileSha256,
      supervisorUserId: supervisor.userId, shiftSessionId: Number(session.id), guards: 60 });
    const materialBatch = await createQrBatchForMix(adminPage, processPage, { runId, area: 'ALMACEN', quantity: 6,
      namespace: scenario.fixtureNamespace, label: 'material inputs', journal });
    const containerBatch = await createQrBatchForMix(adminPage, processPage, { runId, area: 'EXTRUSION', quantity: 1,
      namespace: scenario.fixtureNamespace, label: 'mix container', journal });
    const rows = materialPrep.materials.slice().sort((a, b) => Number(a.material.id) - Number(b.material.id));
    const tokens = materialBatch.tokens.slice().sort((a, b) => normalized(a.code).localeCompare(normalized(b.code)));
    const receipts = [];
    for (const [index, fixture] of rows.entries()) {
      const ingredient = recipe.items.find((row) => row.materialId === Number(fixture.material.id));
      if (!ingredient) fail('MIXPREP_INGREDIENT_MISSING', 'A sealed ingredient is missing.');
      const scanPayload = await previewIndustrialQr({ page: adminPage, runId, namespace: scenario.fixtureNamespace,
        batch: materialBatch.batch, token: tokens[index] });
      const receipt = await receiveMaterialThroughUi(adminPage, { runId, namespace: scenario.fixtureNamespace,
        material: fixture.material, unit: fixture.unit, location: materialPrep.receivingLocation,
        qrCode: tokens[index].code, scanPayload, quantity: ingredient.quantity, receiptIndex: index + 1, journal, stockPage });
      receipts.push(receipt);
    }
    const children = await fulfillOrder({ admin: adminPage, processPage, plan: { runId, fixtureNamespace: scenario.fixtureNamespace },
      receipts, areaId: supervisor.areaId, journal, notificationScope });
    const expectedQrByMaterial = new Map(receipts.map((receipt) => [receipt.materialId, children[receipt.materialId]]));
    if (expectedQrByMaterial.size !== 6 || [...expectedQrByMaterial.values()].some((code) => !String(code || '').includes('-SN'))) {
      fail('MIXPREP_WIP_CHILD_MISSING', 'Six distinct persisted WIP child QR identities are required before mixing.');
    }
    const queuedMix = await mixThroughVisibleUi(processPage, { scenario, formula: scenario.source,
      containerQr: containerBatch.tokens[0].code, expectedQrByMaterial, approver, actorUserId: supervisor.userId,
      sessionId: Number(session.id), journal });
    const activeRow = await activatePreparedQueueThroughUi(processPage, { runId, queue: queuedMix.row,
      extruderId: scenario.extruderId, formulaId: scenario.source.formulaId, sessionId: session.id, journal });
    const mix = { ...queuedMix, row: activeRow, status: activeRow.status };
    const balance = await apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`);
    if (mix.status !== 'ACTIVA' || Number(balance.batch_size_kg) !== 500 || Number(balance.remaining_mixture_kg) !== 500 ||
        Number(balance.good_output_kg) !== 0 || Number(balance.total_scrap_kg) !== 0) {
      fail('MIXPREP_BALANCE_INVALID', 'The prepared mix must be active with its untouched 500 kg balance.');
    }
    const rackCount = runId === 'RUN-12' ? 1 : 2;
    const rackBatch = await createQrBatchForMix(adminPage, processPage, { runId, area: 'EXTRUSION', quantity: rackCount,
      namespace: scenario.fixtureNamespace, label: 'PTI racks', journal });
    const rackQrCodes = rackBatch.tokens.map((token) => token.code);
    let production = null;
    let racks;
    if (runId === 'RUN-12') {
      await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
      racks = [await createRackThroughVisibleUi(processPage, { qrCode: rackQrCodes[0], namespace: scenario.fixtureNamespace, journal })];
    } else {
      const productionScenario = { ...scenario, syntheticMeasurementContract: { ...scenario.syntheticMeasurementContract,
        sourceProduction: { physicalEvidence: false, provenance: 'TEST_ONLY_SYNTHETIC', ptiUnitWeightKg: 0.9,
          pieces: 200, netWeightKg: 180, estimatedScrapWeightKg: 0, scrapReason: 'DESPERDICIO_OPERATIVO',
          rackCapacityPieces: 100, rackCount: 2 } } };
      production = await registerSourceProductionThroughUi(processPage, { scenario: productionScenario,
        sourceQueue: mix.row, rackQrCodes, journal });
      racks = production.racks;
    }
    const trace = await apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(containerBatch.tokens[0].code)}`);
    const preparationId = Number(mix.row.process_preparation_id || trace?.traceable_item?.metadata?.preparation_id);
    const containerTraceableId = Number(trace?.traceable_item?.id);
    if (!Number.isSafeInteger(preparationId) || preparationId <= 0 || !Number.isSafeInteger(containerTraceableId) || containerTraceableId <= 0) {
      fail('MIXPREP_TRACEABILITY_MISSING', 'The persisted mixture must resolve to its preparation and traceable item.');
    }
    return Object.freeze({ runId, namespace: scenario.fixtureNamespace, executionKey: scenario.executionKey,
      target: { ...require('./industrial-target-preflight.cjs').TARGET_IDENTITY, instanceId: expectedInstanceId },
      chainFileSha256: chain.fileSha256, shiftSessionId: Number(session.id), shiftCode: session.shift_code,
      supervisorUserId: supervisor.userId, extruderId: scenario.extruderId, formulaId: Number(scenario.source.formulaId),
      ptiProductId: Number(scenario.source.ptiProductId), queueId: Number(mix.row.id), mixtureQr: containerBatch.tokens[0].code,
      containerTraceableId, preparationId, rackQrCodes, rackIds: racks.map((rack) => Number(rack.id)),
      initialKg: 500, remainingKg: production ? Number(production.balance.remaining_mixture_kg) : 500,
      productionEntryIds: production ? production.productionEntries.map((entry) => Number(entry.id)) : [], approval: mix.approval });
  } finally {
    try { fs.closeSync(fd); if (fs.readFileSync(lockFile, 'utf8') === lockToken) fs.unlinkSync(lockFile); } catch { /* Keep a stale lock for inspection. */ }
  }
}

module.exports = { resolveMixPlan, prepareMixThroughVisibleUi, loginVisible, apiGet, apiResponseData, assertAuthMe, assertGlobalQrActor, assertSealedMaterial,
  createQrBatchForMix, createRackThroughVisibleUi, registerSourceProductionThroughUi, assertQueueMachineEmpty };
