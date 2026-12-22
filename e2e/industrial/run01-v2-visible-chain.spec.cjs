'use strict';

// RUN-01 v2 fail-closed visible-run gate. The sealed extension owns catalog
// codes and synthetic measurements; operation identities must come from a
// separately sealed RUN-01 binding. This spec deliberately performs no DML
// unless the orchestrator explicitly reviews, serializes and enables it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { test, expect } = require('@playwright/test');
const { parseProfileAccounts } = require('../qa-authentication/credential-parser.cjs');
const extensionV2 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { FIXTURE_MARKER } = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const INDUSTRIAL_STORE = path.join(LOCAL, 'TraceFlow', 'qa-industrial');
const BINDINGS_FILE = path.resolve(process.env.TRACEFLOW_QA_RUN_BINDINGS_FILE || path.join(INDUSTRIAL_STORE, 'industrial-run-provisioning.v1.json'));
const APPROVAL_FILE = path.join(LOCAL, 'TraceFlow', 'qa-access-credentials', 'qa-manual-access.txt');
const ENABLED = process.env.TRACEFLOW_RUN01_EXECUTE === '1';
const SERIALIZED = process.env.TRACEFLOW_INDUSTRIAL_SERIALIZED_RUN === 'RUN-01';
const REVIEWED = process.env.TRACEFLOW_RUN01_REVIEWED === '1';

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readProtectedJson(file, allowedRoot, label) {
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realRoot, realFile)) throw new Error('path check failed');
    return JSON.parse(fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    fail('RUN01_BINDING_UNAVAILABLE', `${label} is unavailable or invalid under the protected local TraceFlow store; no UI write was attempted.`);
  }
}

function exactId(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) fail('RUN01_REFERENCE_INVALID', `${label} must be a persisted positive ID.`);
  return id;
}

function verifyRun01Measurements(catalog) {
  const contract = catalog?.run01?.syntheticMeasurementContract;
  if (catalog?.run01?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !contract ||
      contract.provenance !== 'TEST_ONLY_SYNTHETIC' || contract.physicalEvidence !== false) {
    fail('RUN01_V2_MEASUREMENT_CONTRACT_MISSING', 'The sealed v2 RUN-01 fixture plan is missing or claims physical evidence.');
  }
  const namespaceToken = String(catalog.executionKey).replace(/-/g, '').slice(0, 12);
  const checkRef = (value, suffix) => {
    if (typeof value !== 'string' || !value.includes(`RUN01_${suffix}_${namespaceToken}`)) {
      fail('RUN01_MEASUREMENT_NAMESPACE_MISMATCH', `The sealed ${suffix} measurement reference is not bound to the v2 fixture execution key.`);
    }
  };
  if (Number(contract.outputQuantity) !== 1 || Number(contract.outputMeters) !== 100 || Number(contract.outputWeightKg) !== 6.5 ||
      contract.measurement?.kind !== 'output' || contract.measurement?.unit !== 'kg' || Number(contract.measurement?.value) !== 6.5 ||
      contract.measurement?.provenance !== 'TEST_ONLY_SYNTHETIC' || contract.measurement?.physicalEvidence !== false) {
    fail('RUN01_OUTPUT_MEASUREMENT_MISMATCH', 'RUN-01 must consume the explicit sealed output fixture 1 roll, 100 m, 6.5 kg, TEST_ONLY_SYNTHETIC.');
  }
  checkRef(contract.measurement.reference, 'OUTPUT');
  const rack = contract.rackIngress;
  if (rack?.kind !== 'rack-ingress' || rack.provenance !== 'TEST_ONLY_SYNTHETIC' || rack.physicalEvidence !== false ||
      Number(rack.quantitySpools) !== 8 || Number(rack.ptiUnitWeightGrossKg) !== 1 || Number(rack.ptiSpoolTareKg) !== 0.1 ||
      Number(rack.ptiNetMaterialWeightKg) !== 0.9 || Number(rack.rackGrossWeightKg) !== 9 || Number(rack.rackTareWeightKg) !== 1 ||
      Number(rack.ptiGrossTotalKg) !== 8 || Number(rack.ptiSpoolTareTotalKg) !== 0.8 || Number(rack.ptiNetMaterialTotalKg) !== 7.2) {
    fail('RUN01_RACK_MEASUREMENT_MISMATCH', 'RUN-01 rack ingress differs from the exact sealed synthetic contract; no weight may be inferred.');
  }
  checkRef(rack.grossScaleReference, 'RACK_GROSS');
  checkRef(rack.tareScaleReference, 'RACK_TARE');
  const close = contract.rollClose;
  if (close?.kind !== 'roll-close' || close.provenance !== 'TEST_ONLY_SYNTHETIC' || close.physicalEvidence !== false ||
      Number(close.outputQuantity) !== 1 || Number(close.outputMeters) !== 100 || Number(close.outputWeightKg) !== 6.5 ||
      Number(close.scrapWeightKg) !== 0 || close.scrapDecision !== 'NO_SCRAP_TEST_ONLY' ||
      Number(close.inputNetKg) !== 7.2 || Number(close.remainingWipKg) !== 0.7) {
    fail('RUN01_ROLL_CLOSE_MEASUREMENT_MISMATCH', 'RUN-01 roll close differs from the exact sealed synthetic values or has no explicit no-scrap decision.');
  }
  checkRef(close.outputScaleReference, 'ROLL');
  return Object.freeze({ namespace: catalog.namespace, executionKey: catalog.executionKey, measurements: contract });
}

function verifyV2CatalogBinding(chain, expectedInstanceId) {
  if (chain?.chainVersion !== 2 || chain?.version !== 2) {
    fail('RUN01_V2_SEAL_REQUIRED', 'The protected chain is not sealed at v2; no RUN-01 operation or database write is permitted.');
  }
  const document = chain.document;
  const evidence = document?.extensionEvidence;
  const catalog = evidence?.fixtureCatalog;
  extensionV2.assertFixtureCatalog(catalog);
  if (document?.target?.instanceId !== expectedInstanceId || document?.target?.database !== 'sistema_enterprise_qa_industrial_disposable' ||
      document?.target?.host !== '127.0.0.1' || Number(document?.target?.port) !== 5432 ||
      document?.target?.marker !== 'traceflow-qa-industrial-disposable-v1') {
    fail('RUN01_V2_TARGET_MISMATCH', 'The sealed v2 extension is not bound to the independently verified industrial QA instance.');
  }
  if (catalog.run01?.bomCode !== catalog.records?.bom?.code || catalog.records?.bomItem?.ptiFormulaSuffix !== 'A' ||
      catalog.records?.pti?.formulaCode !== catalog.records?.formula?.code || catalog.records?.formula?.extruder_machine_number !== 2 ||
      catalog.records?.materials?.length !== 6 || catalog.records.materials.some((row) => !String(row.internal_code).startsWith('MP-'))) {
    fail('RUN01_V2_FIXTURE_CATALOG_MISMATCH', 'The sealed v2 formula A, raw material classifier, PTI A or BOM/item references do not align.');
  }
  const measurementPlan = verifyRun01Measurements(catalog);
  const scope = evidence.catalogScope;
  const ids = scope?.insertedRecordIds;
  if (!ids || Number(scope.run01?.formulaId) !== Number(ids.formulaIds?.[0]) ||
      Number(scope.run01?.ptiProductId) !== Number(ids.ptiProductIds?.[0]) || Number(scope.run01?.bomId) !== Number(ids.bomId) ||
      Number(ids.bomItemId) <= 0 || scope.run01?.status !== 'FIXTURE_ONLY_NOT_EXECUTED') {
    fail('RUN01_V2_PERSISTED_IDS_MISSING', 'The protected v2 seal does not carry the exact persisted formula/PTI/BOM IDs required for UI readbacks.');
  }
  const fixtureCatalogSha256 = crypto.createHash('sha256')
    .update(extensionV2.canonicalJson(catalog), 'utf8').digest('hex');
  return Object.freeze({ chain, catalog, ids, extruderId: Number(scope.references.extruderId), fixtureCatalogSha256, measurementPlan });
}

function verifyOperationalBinding(document, expectedInstanceId, fixture) {
  const target = document?.target || {};
  if (target?.database !== 'sistema_enterprise_qa_industrial_disposable' || target?.host !== '127.0.0.1' ||
      Number(target?.port) !== 5432 || target?.marker !== 'traceflow-qa-industrial-disposable-v1' ||
      target?.instanceId !== expectedInstanceId || document?.extensionFileSha256 !== fixture.chain.fileSha256) {
    fail('RUN01_OPERATION_BINDING_TARGET_MISMATCH', 'RUN-01 operation bindings are not bound to the exact TEST_ONLY industrial target.');
  }
  const binding = document.runs?.['RUN-01'];
  const key = String(binding?.executionKey || '').toUpperCase();
  const namespace = String(binding?.namespace || '');
  if (!binding || binding.status !== 'PREREQUISITES_READBACK_VERIFIED' ||
      !/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/.test(key) ||
      namespace !== `TFQA-ORCH-V1-RUN01-${key}` || binding.formula?.suffix !== 'A' ||
      binding.formula?.fixtureCatalogSha256 !== fixture.fixtureCatalogSha256) {
    fail('RUN01_OPERATION_BINDING_INVALID', 'RUN-01 operation execution key and namespace are missing or invalid.');
  }
  const refs = binding;
  const materialRows = fixture.catalog.materials;
  if (!Array.isArray(refs.ingredients) || refs.ingredients.length !== materialRows.length ||
      Number(refs.formula?.id) !== Number(fixture.ids.formulaIds[0]) || refs.formula?.code !== fixture.catalog.formula.code) {
    fail('RUN01_PREREQUISITE_FIXTURES_INCOMPLETE', 'RUN-01 v2 formula A requires six sealed TEST_ONLY ingredient and formula references; none may be inferred.');
  }
  const ingredientByCode = new Map(fixture.catalog.formulas[0].ingredients.map((row) => [row.internal_code, row]));
  for (const material of materialRows) {
    const ingredient = refs.ingredients.find((row) => String(row?.internalCode || '').toUpperCase() === material.internal_code.toUpperCase());
    const expectedQuantity = Number(ingredientByCode.get(material.internal_code)?.quantity);
    const receipt = ingredient?.receipt;
    const odc = ingredient?.odc;
    if (!ingredient || Number(ingredient.materialId) !== Number(fixture.ids.materialIds[material.index - 1]) ||
        Number(ingredient.quantityKg) !== expectedQuantity || !receipt?.batchId || !receipt?.lotId ||
        !String(receipt.qrCode || '').includes(namespace) || !String(receipt.folio || '').includes(namespace) ||
        Number(receipt.quantityKg) !== expectedQuantity || !odc?.uuid || !odc?.number || odc.status !== 'SURTIDA' ||
        Number(odc.itemId) <= 0 || !String(odc.childWipQr || '').includes(namespace) ||
        Number(odc.lotId) !== Number(receipt.lotId)) {
      fail('RUN01_RECEIPT_ODC_FIXTURE_MISMATCH', `RUN-01 lacks a TEST_ONLY receipt, fulfilled ODC item and generated WIP QR readback for v2 raw material ${material.internal_code}.`);
    }
  }
  if (Number(refs.container?.batchId) <= 0 || !String(refs.container?.qrCode || '').includes(namespace) ||
      String(refs.container?.area || '').toUpperCase() !== 'EXTRUSION') {
    fail('RUN01_CONTAINER_FIXTURE_MISMATCH', 'RUN-01 requires an existing TEST_ONLY mix-container QR batch bound to Extrusion.');
  }
  return Object.freeze({ ...binding, executionKey: key, namespace, references: refs });
}

async function readApi(page, route) {
  const response = await page.request.get(`${API_ORIGIN}${route}`);
  if (!response.ok()) fail('RUN01_READBACK_FAILED', `Read-only catalog GET ${route} returned HTTP ${response.status()}.`);
  const body = await response.json().catch(() => null);
  return body?.data?.data ?? body?.data ?? body;
}

function loadGlobalReadbackActor() {
  const source = readProtectedJsonText(APPROVAL_FILE, path.join(LOCAL, 'TraceFlow'), 'protected TEST_ONLY global readback actor');
  const candidates = parseProfileAccounts(source).filter((account) =>
    ['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(String(account.role || '').toUpperCase()) &&
    account.area == null && /^qa_/i.test(account.username || '') && account.password);
  if (!candidates.length) fail('RUN01_READBACK_ACTOR_MISSING', 'A protected TEST_ONLY global Admin/Superadmin actor is required to read v2 catalog values.');
  return candidates[0];
}

async function loginVisible(page, account) {
  await page.goto(`${UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const loginPromise = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginPromise;
  if (response.status() !== 200) fail('RUN01_READBACK_LOGIN_FAILED', `Protected TEST_ONLY readback actor login failed with HTTP ${response.status()}.`);
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  if (!user || !['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(String(user.role?.code || user.role?.name || user.role || '').toUpperCase())) {
    fail('RUN01_READBACK_LOGIN_ROLE_MISMATCH', 'Visible login returned a user outside the global Admin/Superadmin readback allowlist.');
  }
}

function readProtectedJsonText(file, allowedRoot, label) {
  try {
    const root = fs.realpathSync(allowedRoot);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, realFile)) throw new Error('path check failed');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    fail('RUN01_READBACK_ACTOR_MISSING', `${label} is unavailable or outside the protected local TraceFlow store.`);
  }
}

function rows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

async function readV2CatalogThroughUi(page, fixture) {
  const [materialsPayload, formulasPayload, ptiPayload, bomsPayload, machinesPayload] = await Promise.all([
    readApi(page, '/api/materials?pageSize=10000'),
    readApi(page, '/api/extrusion/formulas'),
    readApi(page, '/api/extrusion/pti-products?is_active=true'),
    readApi(page, '/api/telares/boms'),
    readApi(page, '/api/extrusion/machines'),
  ]);
  const materials = rows(materialsPayload);
  const formulas = rows(formulasPayload);
  const ptiProducts = rows(ptiPayload);
  const boms = rows(bomsPayload);
  const machines = rows(machinesPayload);
  for (const expected of fixture.catalog.materials) {
    const actual = materials.find((row) => Number(row.id) === Number(fixture.ids.materialIds[expected.index - 1]));
    if (!actual || String(actual.internal_code).toUpperCase() !== expected.internal_code.toUpperCase() || actual.is_active !== true) {
      fail('RUN01_MATERIAL_LIVE_READBACK_MISMATCH', `The live UI-backed catalog does not confirm active v2 material ${expected.internal_code}.`);
    }
  }
  const formula = formulas.find((row) => Number(row.id) === Number(fixture.ids.formulaIds[0]));
  const pti = ptiProducts.find((row) => Number(row.id) === Number(fixture.ids.ptiProductIds[0]));
  const bom = boms.find((row) => Number(row.id) === Number(fixture.ids.bomId));
  const extruder = machines.find((row) => Number(row.id) === Number(fixture.extruderId));
  if (!formula || formula.code !== fixture.catalog.formula.code || formula.is_active !== true ||
      !pti || pti.code !== fixture.catalog.pti.code || pti.is_active !== true ||
      !bom || bom.code !== fixture.catalog.bom.code || bom.is_active !== true ||
      !extruder || String(extruder.code).toUpperCase() !== 'EXT-02' || extruder.is_active !== true || extruder.status !== 'ACTIVE') {
    fail('RUN01_CATALOG_LIVE_READBACK_MISMATCH', 'The live UI-backed formula A, PTI A, BOM or EXT-02 readback does not match the sealed v2 IDs and codes.');
  }
  if (Number(formula.extruder_machine_number) !== 2 ||
      !Array.isArray(formula.ingredients) || formula.ingredients.length !== fixture.catalog.formula.ingredients.length ||
      formula.ingredients.some((row, index) => String(row.material?.internal_code || row.internal_code || '').toUpperCase() !==
        fixture.catalog.formula.ingredients[index].internal_code.toUpperCase())) {
    fail('RUN01_FORMULA_LIVE_READBACK_MISMATCH', 'The live formula does not retain all six v2 material bindings and EXT-02 assignment.');
  }
  const bomItemReferences = bom.items || bom.bom_items || [];
  if (!bomItemReferences.some((row) => Number(row.id) === Number(fixture.ids.bomItemId) &&
      Number(row.pti_product_id || row.ptiProduct?.id) === Number(fixture.ids.ptiProductIds[0]))) {
    fail('RUN01_BOM_ITEM_LIVE_READBACK_MISMATCH', 'The live BOM item does not reference the exact v2 PTI A persisted ID.');
  }
  return Object.freeze({ materials, formula, pti, bom, extruder });
}

test.describe('RUN-01 · v2 visible UI chain · TEST_ONLY', () => {
  test('offline contract binds v2 synthetic measurements to its fixture namespace', () => {
    const catalog = extensionV2.buildFixtureCatalog('00000000-0000-4000-8000-000000000001');
    extensionV2.assertFixtureCatalog(catalog);
    const plan = verifyRun01Measurements(catalog);
    assert.equal(plan.namespace, catalog.namespace);
    assert.equal(plan.measurements.provenance, 'TEST_ONLY_SYNTHETIC');
    assert.equal(plan.measurements.physicalEvidence, false);
    assert.equal(plan.measurements.rackIngress.rackGrossWeightKg, 9);
    assert.equal(plan.measurements.rackIngress.rackTareWeightKg, 1);
    assert.equal(plan.measurements.rollClose.remainingWipKg, 0.7);
  });

  test('preflight requires a sealed v2 chain and exact live catalog readbacks before any operational write', async ({ page }) => {
    test.setTimeout(180000);
    if (!ENABLED) test.skip(true, 'RUN-01 is preflight-only until root review, v2 seal, bindings and serialized QA writer are ready.');
    if (!REVIEWED || !SERIALIZED) fail('RUN01_ORCHESTRATOR_GATE_REQUIRED', 'The orchestrator must review the runner and serialize RUN-01 before enabling writes.');
    if (new URL(UI_ORIGIN).origin !== UI_ORIGIN || new URL(API_ORIGIN).origin !== API_ORIGIN) {
      fail('RUN01_ORIGIN_MISMATCH', 'RUN-01 is pinned to the authorized local UI/API origins.');
    }
    await industrialGlobalSetup();
    const expectedInstanceId = readIndustrialExpectedInstanceId();
    const health = await page.request.get(`${API_ORIGIN}/api/health/test-target`);
    const healthBody = await health.json().catch(() => null);
    assertIndustrialTargetResponse(health.status(), healthBody, expectedInstanceId);

    const chain = extensionV2.readAndVerifyExtensionChain({ localDataDir: LOCAL, expectedInstanceId });
    const fixture = verifyV2CatalogBinding(chain, expectedInstanceId);
    const operationDoc = readProtectedJson(BINDINGS_FILE, INDUSTRIAL_STORE, 'RUN-01 protected provisioning artifact');
    const binding = verifyOperationalBinding(operationDoc, expectedInstanceId, fixture);
    // Human review happens before writes. The screen and catalog GETs are
    // read-only; all operation mutations must be entered through visible UI.
    const actor = loadGlobalReadbackActor();
    await loginVisible(page, actor);
    await page.goto(`${UI_ORIGIN}/production/mixing`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/127\.0\.0\.1:5174/);
    const catalog = await readV2CatalogThroughUi(page, fixture);
    assert.equal(catalog.formula.code, fixture.catalog.formula.code);
    assert.equal(catalog.pti.code, fixture.catalog.pti.code);
    assert.equal(catalog.bom.code, fixture.catalog.bom.code);
    assert.equal(binding.ingredients.length, 6);

    // The current protected extension contains only a fixture plan. Do not
    // treat it as a run result; leave the actual DML-capable UI chain to the
    // reviewed executor once it has verified ODC-created WIP child QR values.
    fail('RUN01_OPERATIONAL_CHAIN_NOT_BOUND', 'Preflight passed, but the current v2 seal does not provide the generated ODC/WIP, queue, shift, rack custody and finished-roll genealogy readbacks required to execute the visible chain. No operational write was sent.');
  });
});

module.exports = { verifyRun01Measurements, verifyV2CatalogBinding, verifyOperationalBinding };
