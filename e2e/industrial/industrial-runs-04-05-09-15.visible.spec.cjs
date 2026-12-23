'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, readField, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const {
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  createIndustrialRunFixtureBlueprint,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');
const {
  API_ORIGIN,
  UI_ORIGIN,
  performApprovedUiStep,
  buildSyntheticPtiIngress,
  buildSyntheticPtiOutputMeasurement,
  buildRackCreationPayload,
  buildProcessOrderPayload,
} = require('./industrial-runs-01-04-05-09-15.adapters.v1.cjs');

const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const industrialStore = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
const workspaceRoot = path.resolve(__dirname, '../..');
const bindingsFile = path.resolve(process.env.TRACEFLOW_QA_RUN_BINDINGS_FILE || path.join(industrialStore, 'industrial-run-bindings.v1.json'));
const actorFile = path.join(industrialStore, 'industrial-accounts.env');
const approvalFile = path.join(localDataDir, 'TraceFlow', 'qa-access-credentials', 'qa-manual-access.txt');
const ALLOWED_RUNS = Object.freeze(['RUN-04', 'RUN-05', 'RUN-09', 'RUN-15']);

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function protectedRead(file, allowedRoot, label) {
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const fileStat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || !isInside(realRoot, realFile)
        || isInside(fs.realpathSync(workspaceRoot), realFile)) {
      throw new Error('protected path check failed');
    }
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new Error(`${label} is unavailable or outside the protected local TraceFlow store.`);
  }
}

function loadRunBinding(runId, expectedInstanceId) {
  const content = protectedRead(bindingsFile, industrialStore, 'Protected TEST_ONLY seeder bindings');
  let document;
  try { document = JSON.parse(content); } catch { throw new Error(`${runId} seeder binding artifact is not valid JSON; no UI operation was attempted.`); }
  if (document.formatVersion !== 1 || document.testOnly !== true || document.marker !== FIXTURE_MARKER
      || document.targetDatabase !== 'sistema_enterprise_qa_industrial_disposable'
      || document.instanceId !== expectedInstanceId) {
    throw new Error(`${runId} seeder binding artifact is not bound to the verified industrial instance and TEST_ONLY marker; no UI operation was attempted.`);
  }
  const binding = document.runs?.[runId];
  const key = String(binding?.executionKey || '').toUpperCase();
  const expectedNamespace = `TFQA-ORCH-V1-${runId.replace('-', '')}-${key}`;
  if (!binding || binding.testOnly !== true || binding.marker !== FIXTURE_MARKER
      || !/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/.test(key)
      || binding.namespace !== expectedNamespace || !binding.references || typeof binding.references !== 'object') {
    throw new Error(`${runId} seeder execution-key binding is missing or malformed; no UI operation was attempted.`);
  }
  return Object.freeze({ ...binding, runId, executionKey: key, references: binding.references });
}

function required(value, runId, referenceName) {
  if (value == null || value === '') throw new Error(`${runId} seeder reference missing: ${referenceName}; no UI write was attempted.`);
  return value;
}

function positiveId(value, runId, referenceName) {
  const parsed = Number(required(value, runId, referenceName));
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${runId} seeder reference invalid: ${referenceName} must be a positive persisted ID.`);
  return parsed;
}

function validateBindingReferences(runId, binding) {
  const refs = binding.references;
  if (runId === 'RUN-04' || runId === 'RUN-05') {
    positiveId(refs.formulaId, runId, 'references.formulaId');
    positiveId(refs.extruderId, runId, 'references.extruderId');
    const minimum = runId === 'RUN-04' ? 1 : 2;
    if (!Array.isArray(refs.containerQrCodes) || refs.containerQrCodes.length < minimum) {
      throw new Error(`${runId} seeder reference missing: references.containerQrCodes must contain ${minimum === 1 ? 'one' : 'at least two'} generated TEST_ONLY QRs.`);
    }
    if ((runId === 'RUN-04' && refs.containerQrCodes.length !== 1)
        || (runId === 'RUN-05' && refs.containerQrCodes.length > 10)) {
      throw new Error(`${runId} seeder reference mismatch: container QR count violates the existing run contract.`);
    }
    if (!Array.isArray(refs.inputs) || !refs.inputs.length) throw new Error(`${runId} seeder reference missing: references.inputs with FIFO child QR, material ID and quantity.`);
    refs.inputs.forEach((row, index) => {
      required(row?.qrCode, runId, `references.inputs[${index}].qrCode`);
      positiveId(row?.materialId, runId, `references.inputs[${index}].materialId`);
      if (!(Number(row.quantity) > 0)) throw new Error(`${runId} seeder reference invalid: references.inputs[${index}].quantity must be positive.`);
    });
  }
  if (runId === 'RUN-09') {
    required(refs.queueQr, runId, 'references.queueQr');
    positiveId(refs.extruderId, runId, 'references.extruderId');
    positiveId(refs.pti?.id, runId, 'references.pti.id');
    if (!(Number(refs.pti?.netUnitWeightKg) > 0)) throw new Error('RUN-09 seeder reference missing: references.pti.netUnitWeightKg confirmed by the active PTI catalog.');
    if (!Number.isInteger(Number(refs.ingressPieces)) || Number(refs.ingressPieces) < 2) throw new Error('RUN-09 seeder reference missing: references.ingressPieces must span at least two synthetic capacity-1 racks.');
    if (!Array.isArray(refs.racks) || refs.racks.length < 2) throw new Error('RUN-09 seeder reference missing: references.racks with two generated TEST_ONLY QR batch bindings.');
    refs.racks.slice(0, 2).forEach((rack, index) => {
      required(rack?.qrCode, runId, `references.racks[${index}].qrCode`);
      positiveId(rack?.batch?.id, runId, `references.racks[${index}].batch.id`);
      if (!(Number(rack.maxCapacity) > 0)) throw new Error(`RUN-09 seeder reference missing: references.racks[${index}].maxCapacity.`);
    });
    if (!(Number(refs.syntheticInputKg) > 0) || !(Number(refs.syntheticOutputKg) > 0)) {
      throw new Error('RUN-09 seeder reference missing: explicit syntheticInputKg and syntheticOutputKg values with TEST_ONLY provenance.');
    }
  }
  if (runId === 'RUN-15') {
    if (!['LAMINADO', 'GLOBO'].includes(String(refs.destinationAreaCode || '').toUpperCase())) throw new Error('RUN-15 seeder reference missing: destinationAreaCode LAMINADO or GLOBO.');
    positiveId(refs.specificationId, runId, 'references.specificationId');
    required(refs.roll?.qrCode, runId, 'references.roll.qrCode');
    required(refs.roll?.rollCode, runId, 'references.roll.rollCode');
    if (String(refs.roll?.currentStage || '').toUpperCase() !== 'TELARES'
        || String(refs.roll?.nextAllowedStage || '').toUpperCase() !== String(refs.destinationAreaCode).toUpperCase()
        || String(refs.roll?.status || '').toUpperCase() !== 'DISPONIBLE') {
      throw new Error('RUN-15 seeder reference mismatch: roll must be TEST_ONLY, DISPONIBLE in TELARES, with the destination as nextAllowedStage.');
    }
  }
  return refs;
}

function loadProcessActor(role, area) {
  let accounts;
  try {
    const source = protectedRead(actorFile, industrialStore, 'Protected TEST_ONLY actor credentials');
    accounts = source.split(/\n\s*\n/).filter((block) => block.trim()).map((block) => ({
      username: readField(block, 'username'),
      password: readField(block, 'password'),
      role: roleCode(readField(block, 'role')),
      area: areaCode(readField(block, 'area')),
    })).filter((account) => account.username && account.password);
  } catch { throw new Error(`Protected TEST_ONLY ${role} credentials are unavailable; no UI mutation was attempted.`); }
  const matches = accounts.filter((account) => account.role === role && account.area === area && /^qa_release_/i.test(account.username));
  if (matches.length !== 1) throw new Error(`Protected TEST_ONLY ${role} account for ${area} is missing or ambiguous; no UI mutation was attempted.`);
  return matches[0];
}

function loadMixApprover() {
  let accounts;
  try { accounts = parseProfileAccounts(protectedRead(approvalFile, path.join(localDataDir, 'TraceFlow'), 'Protected TEST_ONLY Admin/Superadmin credentials')); } catch { throw new Error('Protected TEST_ONLY Admin/Superadmin approval credentials are unavailable; no mix request was submitted.'); }
  const matches = accounts.filter((account) => ['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(account.role)
    && account.area == null && /^qa_/i.test(account.username));
  if (!matches.length) throw new Error('RUN-04/05 require a protected TEST_ONLY global Admin/Superadmin for the temporary mix approval; none was found, no mix request was submitted.');
  return matches[0];
}

async function preflightTarget(page) {
  if (new URL(UI_ORIGIN).origin !== UI_ORIGIN || new URL(API_ORIGIN).origin !== API_ORIGIN) throw new Error('Configured local UI/API origins differ from the authorized loopback endpoints.');
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const response = await page.request.get(`${API_ORIGIN}/api/health/test-target`);
  const body = await response.json().catch(() => null);
  const identity = assertIndustrialTargetResponse(response.status(), body, expectedInstanceId);
  return Object.freeze({
    expectedInstanceId,
    targetIdentity: Object.freeze({ ...identity, verified: true, instanceId: expectedInstanceId }),
  });
}

async function loginThroughVisibleForm(page, account, expectedRole) {
  await page.goto(`${UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const responsePromise = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await responsePromise;
  if (response.status() !== 200) throw new Error(`Protected TEST_ONLY authentication failed with HTTP ${response.status()}; credentials were not exposed.`);
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  const role = String(user?.role?.code || user?.role?.name || user?.role || '').toUpperCase();
  if (role !== expectedRole || !user) throw new Error(`The visible login returned a role outside the ${expectedRole} allowlist.`);
  return user;
}

async function performUiStep({ page, runId, step, binding, endpoint, action, fixtureBindings = [], timeoutMs = 30000 }) {
  let responseBody = null;
  const wantedPath = String(endpoint.path).split('?')[0];
  const onResponse = async (response) => {
    try {
      const url = new URL(response.url());
      if (url.origin === API_ORIGIN && url.pathname === wantedPath
          && response.request().method().toUpperCase() === endpoint.method.toUpperCase()) {
        responseBody = await response.json();
      }
    } catch { responseBody = null; }
  };
  page.on('response', onResponse);
  try {
    const observation = await performApprovedUiStep({
      page,
      runId,
      step,
      fixtureNamespace: binding.namespace,
      endpoint: { origin: API_ORIGIN, ...endpoint },
      action,
      fixtureBindings,
      targetIdentity: page.__traceflowIndustrialTarget.targetIdentity,
      expectedInstanceId: page.__traceflowIndustrialTarget.expectedInstanceId,
      timeoutMs,
    });
    return Object.freeze({ observation, responseBody });
  } finally {
    page.off('response', onResponse);
  }
}

function responseData(body) {
  return body?.data?.data ?? body?.data ?? body;
}

function findRecord(root, predicate, seen = new Set()) {
  if (!root || typeof root !== 'object' || seen.has(root)) return null;
  seen.add(root);
  if (!Array.isArray(root) && predicate(root)) return root;
  const children = Array.isArray(root) ? root : Object.values(root);
  for (const child of children) {
    const match = findRecord(child, predicate, seen);
    if (match) return match;
  }
  return null;
}

function collectRecords(root, predicate, output = [], seen = new Set()) {
  if (!root || typeof root !== 'object' || seen.has(root)) return output;
  seen.add(root);
  if (!Array.isArray(root) && predicate(root)) output.push(root);
  for (const child of Array.isArray(root) ? root : Object.values(root)) collectRecords(child, predicate, output, seen);
  return output;
}

async function enterManualQr(page, qrCode) {
  const manualToggle = page.getByRole('button', { name: /Escribir código|Entrada Manual/ }).last();
  await manualToggle.click();
  const input = page.getByPlaceholder('Escribe o pistolea el código QR...');
  await input.fill(String(qrCode));
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
}

async function runMixThroughUi(page, runId, binding, refs, approver, preflight) {
  await page.goto(`${UI_ORIGIN}/production/mixing`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Preparar Nueva Mezcla', exact: true }).click();
  await expect(page.getByRole('heading', { name: /preparar mezcla/i })).toBeVisible();

  const formulaSelector = page.locator(`select:has(option[value="${Number(refs.formulaId)}"])`).first();
  await formulaSelector.selectOption(String(Number(refs.formulaId)));
  const outputColor = page.locator('#mix-output-color');
  if (await outputColor.count()) {
    const options = await outputColor.locator('option').count();
    if (options > 1) {
      if (!refs.outputColor) throw new Error(`${runId} seeder reference missing: outputColor required by the active formula; no mix request was submitted.`);
      await outputColor.selectOption(String(refs.outputColor));
    }
  }
  const extruderSelector = page.locator('label:has-text("Extrusora destino") + div select');
  await extruderSelector.selectOption(String(Number(refs.extruderId)));
  await page.getByText('Agregar nota (opcional)', { exact: true }).click();
  await page.getByLabel('Nota para el registro de mezcla').fill(`[${FIXTURE_MARKER}:${binding.namespace}] ${binding.executionKey}`);

  const count = Number(binding.runId === 'RUN-04' ? 1 : refs.containerQrCodes.length);
  for (let index = 1; index < count; index += 1) await page.getByRole('button', { name: 'Aumentar cantidad de contenedores' }).click();
  await page.getByRole('button', { name: 'Continuar a insumos' }).click();

  const containerRegion = page.getByRole('region', { name: 'Identificación de contenedores de mezcla' });
  for (const [index, qrCode] of refs.containerQrCodes.slice(0, count).entries()) {
    await performUiStep({
      page, runId, step: `validate_container_qr_${index + 1}`, binding,
      endpoint: { method: 'POST', path: '/api/extrusion/mix/container-qr/validate' },
      fixtureBindings: [qrCode],
      action: async () => {
        await containerRegion.getByRole('button', { name: /Escanear|Cambiar/ }).nth(index).click();
        await enterManualQr(page, qrCode);
        await expect(containerRegion.getByText(qrCode, { exact: true })).toBeVisible();
      },
    });
  }

  for (const [index, inputRef] of refs.inputs.entries()) {
    await page.getByRole('button', { name: 'Escanear costal/WIP' }).nth(index).click();
    await enterManualQr(page, inputRef.qrCode);
    const quantity = page.locator('input[placeholder="0.00"]').last();
    await expect(quantity).toBeVisible();
    await quantity.fill(String(inputRef.quantity));
    await page.getByRole('button', { name: 'Confirmar Dosificación', exact: true }).click();
  }

  const result = await performUiStep({
    page, runId, step: 'submit_mix_with_temporary_approval', binding,
    endpoint: { method: 'POST', path: '/api/extrusion/mix' },
    fixtureBindings: [...refs.containerQrCodes, ...refs.inputs.map((item) => item.qrCode)],
    action: async () => {
      await page.getByRole('button', { name: /Registrar y encolar mezcla/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Autorizar preparación de mezcla' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Usuario o número de nómina de Admin/Superadmin').fill(approver.username);
      await dialog.getByLabel('Contraseña').fill(approver.password);
      await dialog.getByRole('button', { name: 'Autorizar y preparar mezcla', exact: true }).click();
    },
  });
  if (!result.responseBody || result.observation.httpStatus < 200 || result.observation.httpStatus >= 300) {
    throw new Error(`${runId} mix form did not return successful persisted operation evidence.`);
  }
  const queueReadbackPromise = page.waitForResponse((response) => response.request().method() === 'GET'
    && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/queue');
  await page.goto(`${UI_ORIGIN}/extrusion/board`, { waitUntil: 'domcontentloaded' });
  const queueReadback = responseData(await (await queueReadbackPromise).json().catch(() => null));
  const persistedQrText = JSON.stringify(queueReadback || {});
  if (refs.containerQrCodes.slice(0, count).some((qrCode) => !persistedQrText.includes(qrCode))) {
    throw new Error(`${runId} UI queue readback did not expose all TEST_ONLY container QR identities after the mix operation.`);
  }
  await expect(page.getByText(refs.containerQrCodes[0], { exact: false })).toBeVisible({ timeout: 30000 });
  return result;
}

async function readRunBindingAndLogin(page, runId, role, area) {
  const { expectedInstanceId, targetIdentity } = await preflightTarget(page);
  page.__traceflowIndustrialTarget = { expectedInstanceId, targetIdentity };
  const binding = loadRunBinding(runId, expectedInstanceId);
  validateBindingReferences(runId, binding);
  const account = loadProcessActor(role, area);
  const user = await loginThroughVisibleForm(page, account, role);
  const userArea = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  if (userArea !== area) throw new Error(`Authenticated TEST_ONLY actor is not bound to ${area}.`);
  return { binding, refs: binding.references, account, preflight: { expectedInstanceId, targetIdentity } };
}

test.describe('Industrial scenario adapters · visible UI · TEST_ONLY', () => {
  test('RUN-04 one-container mix with protected temporary Admin approval', async ({ page }) => {
    test.setTimeout(180000);
    const { binding, refs, preflight } = await readRunBindingAndLogin(page, 'RUN-04', 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const approver = loadMixApprover();
    await runMixThroughUi(page, 'RUN-04', binding, refs, approver, preflight);
  });

  test('RUN-05 multiple-container mix with protected temporary Admin approval', async ({ page }) => {
    test.setTimeout(180000);
    const { binding, refs, preflight } = await readRunBindingAndLogin(page, 'RUN-05', 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const approver = loadMixApprover();
    await runMixThroughUi(page, 'RUN-05', binding, refs, approver, preflight);
  });

  test('RUN-09 synthetic PTI production splits over two TEST_ONLY racks', async ({ page }) => {
    test.setTimeout(180000);
    const { binding, refs } = await readRunBindingAndLogin(page, 'RUN-09', 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const pti = { id: Number(refs.pti.id), is_active: true, net_unit_weight_kg: Number(refs.pti.netUnitWeightKg) };
    const outputMeasurement = buildSyntheticPtiOutputMeasurement({ pti, quantity: refs.ingressPieces, executionNamespace: binding.namespace });
    if (Math.abs(outputMeasurement.value - Number(refs.syntheticOutputKg)) > 0.000001) {
      throw new Error('RUN-09 seeder reference mismatch: TEST_ONLY synthetic output kg does not equal the declared PTI standard and piece count.');
    }
    const blueprint = createIndustrialRunFixtureBlueprint({
      runId: 'RUN-09', executionKey: binding.executionKey,
      syntheticMeasurements: [
        { kind: 'input', value: Number(refs.syntheticInputKg), unit: 'kg', marker: FIXTURE_MARKER, provenance: MEASUREMENT_PROVENANCE, physicalMeasurement: false },
        outputMeasurement,
      ],
    });
    const racks = refs.racks.slice(0, 2).map((rack) => buildRackCreationPayload({
      blueprint, qrCode: rack.qrCode, qrBatch: rack.batch,
      qrCodeReadback: [rack.qrReadback], maxCapacity: rack.maxCapacity,
    }));
    if (racks.some((rack) => rack.max_capacity >= Number(refs.ingressPieces))) {
      throw new Error('RUN-09 seeder reference mismatch: synthetic rack capacities would not exercise a two-rack allocation.');
    }
    const activeQueueResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/queue');
    const ptiCatalogResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/pti-products');
    const rackInventoryResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/racks');
    await page.goto(`${UI_ORIGIN}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const activeQueueResponse = await activeQueueResponsePromise;
    const ptiCatalogResponse = await ptiCatalogResponsePromise;
    const rackInventoryResponse = await rackInventoryResponsePromise;
    const activeQueue = findRecord(responseData(await activeQueueResponse.json().catch(() => null)), (row) =>
      String(row.consumption_order_qr_id || '').toUpperCase() === String(refs.queueQr).toUpperCase());
    const activePti = findRecord(responseData(await ptiCatalogResponse.json().catch(() => null)), (row) => Number(row.id) === Number(refs.pti.id));
    if (!activeQueue || String(activeQueue.status || '').toUpperCase() !== 'ACTIVA'
        || !activePti || activePti.is_active === false
        || Math.abs(Number(activePti.net_unit_weight_kg) - Number(refs.pti.netUnitWeightKg)) > 0.000001) {
      throw new Error('RUN-09 application readback did not confirm the bound active queue and current PTI catalog standard.');
    }
    const existingRackData = responseData(await rackInventoryResponse.json().catch(() => null));
    const existingRacks = collectRecords(existingRackData, (row) => row.qr_code && row.max_capacity != null);
    const testRackQrSet = new Set(refs.racks.slice(0, 2).map((rack) => String(rack.qrCode).toUpperCase()));
    const unboundCapacity = existingRacks.filter((rack) => {
      if (testRackQrSet.has(String(rack.qr_code || '').toUpperCase())) return true;
      const quantity = Number(rack.current_quantity || 0);
      const capacity = Number(rack.max_capacity || 100);
      return quantity < capacity && (quantity <= 0 || Number(rack.current_pti_product_id || 0) === Number(activePti.id));
    });
    if (unboundCapacity.length) {
      throw new Error('RUN-09 blocked before writing: an unbound existing rack could receive the synthetic ingress; the sealed TEST_ONLY rack namespace is not isolated.');
    }
    const currentOutputMeasurement = buildSyntheticPtiOutputMeasurement({
      pti: activePti, quantity: refs.ingressPieces, executionNamespace: binding.namespace,
    });
    if (Math.abs(currentOutputMeasurement.value - Number(refs.syntheticOutputKg)) > 0.000001) {
      throw new Error('RUN-09 seeder reference mismatch: TEST_ONLY synthetic output kg differs from live PTI standard × piece count.');
    }
    const ingressPayload = buildSyntheticPtiIngress({
      queue: activeQueue,
      pti: activePti,
      quantity: refs.ingressPieces,
      measurement: currentOutputMeasurement,
      newRackQrCodes: refs.racks.slice(0, 2).map((rack) => rack.qrCode),
      executionNamespace: binding.namespace,
    });
    const queueCard = page.getByRole('button').filter({ hasText: refs.queueQr }).first();
    await expect(queueCard).toBeVisible({ timeout: 30000 });
    await queueCard.click();

    await page.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await page.locator('input[type="number"][placeholder="0"]').fill(String(refs.ingressPieces));

    for (const [index, rackRef] of refs.racks.slice(0, 2).entries()) {
      const createRackButton = page.getByRole('button', { name: /Registrar rack y generar QR|Crear rack con QR/ }).first();
      await expect(createRackButton).toBeVisible({ timeout: 30000 });
      await createRackButton.click();
      const dialog = page.getByRole('dialog', { name: 'Registrar rack PTI' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Capacidad Máxima *').fill(String(rackRef.maxCapacity));
      await performUiStep({
        page, runId: 'RUN-09', step: `create_test_only_rack_${index + 1}`, binding,
        endpoint: { method: 'POST', path: '/api/extrusion/racks' }, fixtureBindings: [rackRef.qrCode],
        action: async () => {
          await dialog.getByRole('button', { name: 'Escanear', exact: true }).click();
          await enterManualQr(page, rackRef.qrCode);
          await dialog.getByTestId('submit-create-rack-btn').click();
          await expect(dialog).toBeHidden();
          const generatedLabels = page.getByRole('button', { name: 'Listo', exact: true });
          if (await generatedLabels.isVisible().catch(() => false)) await generatedLabels.click();
        },
      });
    }

    await page.getByRole('button', { name: 'Peso parcial (kg)' }).click();
    await page.locator('input[type="number"][placeholder="0.0"]').fill(String(currentOutputMeasurement.value));
    const optionsSummary = page.getByText('Opciones Adicionales de Turno (Merma / Scrap y Observaciones)', { exact: true });
    await optionsSummary.click();
    await page.getByPlaceholder('Observaciones de empaque, lote o turno...').fill(ingressPayload.notes);
    const rackReadbackPromise = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/racks');
    const ingress = await performUiStep({
      page, runId: 'RUN-09', step: 'synthetic_pti_ingress_and_auto_allocate', binding,
      endpoint: { method: 'POST', path: '/api/extrusion/rack/scan' },
      fixtureBindings: [refs.queueQr, ...refs.racks.slice(0, 2).map((rack) => rack.qrCode)],
      action: async () => {
        const submitButton = page.getByRole('button', { name: /Confirmar ingreso a rack/ });
        await expect(submitButton).toBeEnabled();
        await submitButton.click();
      },
    });
    const racksReadbackResponse = await rackReadbackPromise;
    const racksReadbackBody = await racksReadbackResponse.json().catch(() => null);
    const persistedRacks = collectRecords(responseData(racksReadbackBody), (row) => row.qr_code && row.max_capacity != null);
    const selected = persistedRacks.filter((row) => refs.racks.slice(0, 2).some((rack) => rack.qrCode.toUpperCase() === String(row.qr_code || '').toUpperCase()));
    if (ingress.observation.httpStatus < 200 || ingress.observation.httpStatus >= 300 || selected.length !== 2
        || selected.some((row) => Number(row.current_quantity) !== 1)) {
      throw new Error('RUN-09 UI operation did not prove persisted allocation to both TEST_ONLY racks through application readback.');
    }
  });

  test('RUN-15 request and FIFO pickup persist TEST_ONLY custody in the destination WIP', async ({ page, browser }) => {
    test.setTimeout(180000);
    const { binding, refs, preflight } = await readRunBindingAndLogin(page, 'RUN-15', 'ADMIN_CORTE', 'CORTE');
    const destination = String(refs.destinationAreaCode).toUpperCase();
    const optionsStep = await performUiStep({
      page, runId: 'RUN-15', step: 'read_active_specs_and_eligible_rolls', binding,
      endpoint: { method: 'GET', path: '/api/corte/process-demand-options' },
      action: async () => { await page.goto(`${UI_ORIGIN}/corte/laminado-orders`, { waitUntil: 'domcontentloaded' }); },
    });
    const optionsData = responseData(optionsStep.responseBody);
    const spec = (Array.isArray(optionsData) ? optionsData : []).find((row) => Number(row.id) === Number(refs.specificationId));
    if (!spec || spec.is_active === false || !Array.isArray(spec.eligible_rolls)
        || !spec.eligible_rolls.some((roll) => String(roll.qr_code).toUpperCase() === String(refs.roll.qrCode).toUpperCase())) {
      throw new Error('RUN-15 seeder reference mismatch: active process-demand-options did not list the bound TEST_ONLY specification/roll pair.');
    }
    const orderIntent = buildProcessOrderPayload({
      destinationAreaCode: destination,
      activeSpecification: spec,
      roll: {
        qr_code: refs.roll.qrCode,
        status: refs.roll.status,
        current_stage: refs.roll.currentStage,
        next_allowed_stage: refs.roll.nextAllowedStage,
      },
      executionNamespace: binding.namespace,
    });
    if (orderIntent.specification_id !== Number(refs.specificationId)) throw new Error('RUN-15 UI order adapter differs from the approved TEST_ONLY specification reference.');
    await page.locator('select').nth(0).selectOption(destination);
    await page.locator('select').nth(1).selectOption(String(Number(refs.specificationId)));
    await page.getByLabel('Rollos requeridos').fill('1');
    const createOrder = await performUiStep({
      page, runId: 'RUN-15', step: 'create_process_order', binding,
      endpoint: { method: 'POST', path: '/api/corte/process-orders' },
      fixtureBindings: [{ field: 'specification_id', value: Number(refs.specificationId) }],
      action: async () => { await page.getByRole('button', { name: /Crear solicitud/ }).click(); },
    });
    const order = responseData(createOrder.responseBody);
    if (!order?.id || order.destination_area_code !== destination || Number(order.specification?.id) !== Number(refs.specificationId)) {
      throw new Error('RUN-15 process-order response did not bind to the active TEST_ONLY specification selected in the UI.');
    }

    const destinationRole = destination === 'GLOBO' ? 'OPERADOR_GLOBO' : 'OPERADOR_LAMINADO';
    const destinationActor = loadProcessActor(destinationRole, destination);
    const processContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    try {
      const processPage = await processContext.newPage();
      processPage.__traceflowIndustrialTarget = { expectedInstanceId: preflight.expectedInstanceId, targetIdentity: preflight.targetIdentity };
      await loginThroughVisibleForm(processPage, destinationActor, destinationRole);
      const destinationPath = destination === 'GLOBO' ? '/globo/wip' : '/laminado/wip';
      await processPage.goto(`${UI_ORIGIN}${destinationPath}`, { waitUntil: 'domcontentloaded' });
      const pickupPanel = processPage.getByRole('region', { name: `Recogida FIFO para ${destination}` });
      await expect(pickupPanel).toBeVisible();
      await pickupPanel.getByLabel(new RegExp(`Escanea QR de un rollo asignado a una orden de ${destination}`)).fill(refs.roll.qrCode);
      const orderReadbackPromise = processPage.waitForResponse((response) => response.request().method() === 'GET'
        && new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/corte/process-orders');
      const pickup = await performUiStep({
        page: processPage, runId: 'RUN-15', step: 'confirm_pickup_and_receipt_to_destination_wip', binding,
        endpoint: { method: 'POST', path: '/api/corte/process-pickup-scan' }, fixtureBindings: [refs.roll.qrCode],
        action: async () => { await pickupPanel.getByRole('button', { name: 'Confirmar recogida' }).click(); },
      });
      const persistedOrderResponse = await orderReadbackPromise;
      const persistedOrders = responseData(await persistedOrderResponse.json().catch(() => null));
      const matching = (Array.isArray(persistedOrders) ? persistedOrders : []).find((row) => Number(row.id) === Number(order.id));
      const item = matching?.items?.find((row) => String(row.roll?.qr_code || '').toUpperCase() === String(refs.roll.qrCode).toUpperCase());
      if (pickup.observation.httpStatus < 200 || pickup.observation.httpStatus >= 300
          || String(responseData(pickup.responseBody)?.destination_area_code || '').toUpperCase() !== destination
          || !item || !['PICKED', 'PROCESSED', 'RECEIVED'].includes(String(item.status).toUpperCase())) {
        throw new Error('RUN-15 did not persist the exact TEST_ONLY roll QR in the created order and destination custody readback.');
      }
      await expect(pickupPanel.getByText(refs.roll.rollCode, { exact: false })).toBeVisible();
    } finally {
      await processContext.close();
    }
  });
});
