'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FORMAT = 'traceflow-industrial-run-provisioning';
const FORMAT_VERSION = 1;
const FIXTURE_MARKER = 'TEST_ONLY';
const TARGET_DATABASE = 'sistema_enterprise_qa_industrial_disposable';
const TARGET_MARKER = 'traceflow-qa-industrial-disposable-v1';
const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const RUNS = Object.freeze(['RUN-01', 'RUN-04', 'RUN-05']);
const UUID = /^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/i;

class ProvisioningError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
  }
}

function fail(code, message) { throw new ProvisioningError(code, message); }

function normalizeRunId(value) {
  const runId = String(value || '').trim().toUpperCase();
  if (!RUNS.includes(runId)) fail('RUN_NOT_ASSIGNED', 'Only isolated RUN-01/RUN-04/RUN-05 prerequisite setup is supported.');
  return runId;
}

function requireUuid(value, label) {
  const uuid = String(value || '').trim().toUpperCase();
  if (!UUID.test(uuid)) fail('UUID_INVALID', `${label} must be a fresh UUID.`);
  return uuid;
}

function exactKgMilli(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail('FORMULA_QUANTITY_INVALID', `${label} must be a positive sealed KG quantity.`);
  const milli = Math.round(n * 1000);
  if (Math.abs(n * 1000 - milli) > 0.000001) fail('FORMULA_QUANTITY_PRECISION_INVALID', `${label} exceeds the backend's 0.001 KG precision.`);
  return milli;
}

function getV2Document(verifiedChain) {
  const document = verifiedChain?.document || verifiedChain?.extension || verifiedChain;
  if (!document || !document.extensionEvidence || !document.target || !document.finalOperatingFingerprint) {
    fail('V2_CHAIN_RESULT_INVALID', 'The v2 verifier did not return its verified extension document.');
  }
  return document;
}

function assertTargetBinding(document, expectedInstanceId) {
  const target = document.target;
  if (target.database !== TARGET_DATABASE || target.host !== '127.0.0.1' || Number(target.port) !== 5432 ||
      target.marker !== TARGET_MARKER || target.instanceId !== expectedInstanceId || !UUID.test(String(expectedInstanceId || '')) ||
      document.status !== 'SEALED') {
    fail('V2_TARGET_MISMATCH', 'The verified v2 extension is not sealed for the exact authorized industrial instance.');
  }
  return true;
}

function fixtureRecipeFromVerifiedExtension(verifiedChain, expectedInstanceId) {
  const document = getV2Document(verifiedChain);
  assertTargetBinding(document, expectedInstanceId);
  const fixtureCatalog = document.extensionEvidence?.fixtureCatalog;
  const records = fixtureCatalog?.records;
  const formulaRecords = records?.formulas;
  const formulaVariant = (suffix) => Array.isArray(formulaRecords)
    ? formulaRecords.filter((row) => String(row?.suffix || '').toUpperCase() === suffix)
    : [];
  const formulaAMatches = formulaVariant('A');
  const formulaBMatches = formulaVariant('B');
  const formulaA = formulaAMatches.length === 1 ? formulaAMatches[0] : null;
  const formulaB = formulaBMatches.length === 1 ? formulaBMatches[0] : null;
  const rawMaterials = Array.isArray(records?.materials) ? records.materials : null;
  const sealedFamilyId = Number(document.extensionEvidence?.catalogScope?.references?.familyId);
  const namespace = String(fixtureCatalog?.namespace || document.extensionEvidence?.namespace || '').trim();
  if (fixtureCatalog?.fixtureClass !== FIXTURE_MARKER || !namespace || !records || !formulaA || !formulaB ||
      !Number.isSafeInteger(sealedFamilyId) || sealedFamilyId < 1 ||
      !Array.isArray(rawMaterials) || rawMaterials.length !== 6) {
    fail('V2_RUN_RECIPE_CONTRACT_INVALID', 'The sealed v2 fixture must contain six MP- materials, exact parent family reference and explicit formula A/B contracts for RUN-04/RUN-05.');
  }
  const materialByCode = new Map();
  for (const material of rawMaterials) {
    const code = String(material?.internal_code || '').trim();
    if (!/^MP-/i.test(code) || material.is_active === false ||
        !String(material.description || '').includes(namespace) || !String(material.description || '').includes(FIXTURE_MARKER) ||
        materialByCode.has(code)) {
      fail('V2_RUN_MATERIAL_CONTRACT_INVALID', 'Each v2 input must be a unique, active MP- TEST_ONLY material explicitly bound to the sealed namespace.');
    }
    materialByCode.set(code, material);
  }
  const normalizeFormula = (formula, label) => {
    if (Number(formula.batch_size_kg ?? 500) !== 500 || !Array.isArray(formula.ingredients) || formula.ingredients.length !== 6) {
      fail('V2_RUN_RECIPE_CONTRACT_INVALID', `Formula ${label} must have six ingredients and a 500 KG sealed recipe.`);
    }
    const seen = new Set();
    let sumMilliKg = 0;
    const ingredients = formula.ingredients.map((ingredient, index) => {
      const code = String(ingredient?.internal_code || '').trim();
      const material = materialByCode.get(code);
      const quantityMilliKg = exactKgMilli(ingredient?.quantity, `formula ${label}.ingredients[${index}].quantity`);
      const unit = String(ingredient?.unit || '').trim().toUpperCase();
      if (!material || !/^MP-/i.test(code) || unit !== 'KG' || seen.has(code) ||
          (material.unit_code && String(material.unit_code).toUpperCase() !== 'KG')) {
        fail('V2_RUN_INGREDIENT_BINDING_INVALID', `Formula ${label} must bind every ingredient by exact internal_code to one MP- fixture material in KG.`);
      }
      seen.add(code);
      sumMilliKg += quantityMilliKg;
      return Object.freeze({ internalCode: code, quantityKg: quantityMilliKg / 1000, unit: 'KG', material });
    });
    if (seen.size !== 6 || sumMilliKg !== 500000) fail('V2_RUN_MASS_BALANCE_INVALID', `Formula ${label} exact sealed ingredient quantities must total 500 KG.`);
    return Object.freeze({ code: String(formula.code || ''), name: String(formula.name || ''), is_active: true,
      batch_size_kg: 500, ingredients: Object.freeze(ingredients) });
  };
  const formulas = Object.freeze({ A: normalizeFormula(formulaA, 'A'), B: normalizeFormula(formulaB, 'B') });
  return Object.freeze({
    namespace,
    extensionFileSha256: verifiedChain?.fileSha256 || verifiedChain?.artifactFileSha256 || null,
    extension: document,
    sealedFamilyId,
    formulas,
    materials: Object.freeze([...materialByCode.values()]),
  });
}

function fixtureRecipeForRun(verifiedChain, runId, expectedInstanceId) {
  const recipeSet = fixtureRecipeFromVerifiedExtension(verifiedChain, expectedInstanceId);
  const id = normalizeRunId(runId);
  const variant = 'A';
  const formula = recipeSet.formulas[variant];
  if (!formula.code || !formula.name) fail('V2_FORMULA_IDENTITY_INVALID', `Formula ${variant} must have an explicit code and name.`);
  return Object.freeze({
    ...recipeSet,
    scenarioFormulaVariant: variant,
    formula,
    ingredients: formula.ingredients,
    materials: Object.freeze(formula.ingredients.map((row) => row.material)),
  });
}

function createProvisioningBlueprint({ runId, executionKey, recipe, containerCount } = {}) {
  const id = normalizeRunId(runId);
  const key = requireUuid(executionKey, `${id} executionKey`);
  const ingredients = recipe?.ingredients || recipe?.formula?.ingredients;
  if (!recipe?.namespace || !Array.isArray(ingredients) || ingredients.length !== 6 ||
      ingredients.reduce((sum, row) => sum + exactKgMilli(row.quantityKg, `${row.internalCode}.quantityKg`), 0) !== 500000) {
    fail('FIXTURE_RECIPE_UNVERIFIED', 'Provisioning needs the exact six-ingredient recipe from the verified v2 extension.');
  }
  const expectedCount = id === 'RUN-05' ? Number(containerCount) : 1;
  if (!Number.isInteger(expectedCount) || (id !== 'RUN-05' && expectedCount !== 1) ||
      (id === 'RUN-05' && (expectedCount < 2 || expectedCount > 10))) {
    fail('CONTAINER_COUNT_INVALID', `${id} container count does not match its versioned scenario contract.`);
  }
  const namespace = `TFQA-ORCH-V1-${id.replace('-', '')}-${key}`;
  return Object.freeze({
    formatVersion: FORMAT_VERSION,
    runId: id,
    executionKey: key,
    namespace,
    testOnly: true,
    marker: FIXTURE_MARKER,
    formulaCode: String(recipe.formula?.code || recipe.formulaCode || ''),
    containerCount: expectedCount,
    materialBatchQuantity: ingredients.length,
    totalReceiptKg: 500,
    receipts: Object.freeze(ingredients.map((ingredient, index) => Object.freeze({
      internalCode: ingredient.internalCode,
      quantityKg: ingredient.quantityKg,
      presentationQuantityKg: ingredient.quantityKg,
      unit: 'KG',
      qrIndex: index,
      folio: `${namespace}-RECEIPT-${String(index + 1).padStart(2, '0')}`,
    }))),
    containerQrCount: expectedCount,
    wipRequestMustMatch: 'SEALED_FORMULA_INGREDIENTS_EXACTLY',
    finalRunBindingsWrittenBy: 'SCENARIO_EXECUTOR_AFTER_WIP_FIFO_ROLE_PREFLIGHT',
  });
}

function rowsFrom(payload) {
  const data = payload?.data?.data ?? payload?.data ?? payload;
  if (Array.isArray(data)) return data;
  for (const key of ['items', 'rows', 'materials', 'locations', 'formulas', 'batches', 'tokens', 'qrs']) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [];
}

function assertMaterialReadback({ sealedMaterial, sealedFamilyId, rows, namespace } = {}) {
  const matches = rowsFrom(rows).filter((row) => String(row?.internal_code || '').toUpperCase() === String(sealedMaterial?.internal_code || '').toUpperCase());
  if (matches.length !== 1) fail('MATERIAL_READBACK_NOT_UNIQUE', `The sealed material ${sealedMaterial?.internal_code || '[missing code]'} is missing or duplicated in application readback.`);
  const row = matches[0];
  const observedFamilyId = Number(row.family_id ?? row.family?.id);
  const expectedFamilyId = Number(sealedFamilyId);
  const hasSealedFamily = Number.isSafeInteger(expectedFamilyId) && expectedFamilyId > 0 && observedFamilyId === expectedFamilyId;
  const acceptedByEffectiveClassifier = observedFamilyId === 43 || String(row.internal_code || '').toUpperCase().startsWith('MP-');
  if (row.is_active === false || !hasSealedFamily || !acceptedByEffectiveClassifier ||
      String(row.base_unit?.code || row.base_unit_code || '').toUpperCase() !== 'KG' ||
      !String(row.description || '').includes(namespace) || !String(row.description || '').includes(FIXTURE_MARKER)) {
    fail('MATERIAL_READBACK_CONTRACT_MISMATCH', `The exact sealed material ${sealedMaterial.internal_code} does not match the sealed family, effective raw-material classifier, KG unit, and TEST_ONLY provenance.`);
  }
  return Object.freeze({ id: Number(row.id), internalCode: row.internal_code, familyId: observedFamilyId, unitCode: 'KG', name: row.name });
}

function assertFormulaReadback({ sealedFormula, payload, materialRefs } = {}) {
  const rows = rowsFrom(payload);
  const matches = rows.filter((row) => String(row?.code || '').toUpperCase() === String(sealedFormula?.code || '').toUpperCase());
  const formula = matches.length === 1 ? matches[0] : payload?.data?.formula || payload?.formula || payload?.data?.data;
  const ingredients = formula?.ingredients || formula?.items;
  if (!formula || String(formula.code || '').toUpperCase() !== String(sealedFormula?.code || '').toUpperCase() ||
      formula.is_active === false || Number(formula.batch_size_kg) !== 500 || !Array.isArray(ingredients) || ingredients.length !== 6) {
    fail('FORMULA_READBACK_MISMATCH', 'The current application readback does not contain the exact active sealed six-ingredient 500 KG formula.');
  }
  const materialByCode = new Map(materialRefs.map((row) => [String(row.internalCode).toUpperCase(), row]));
  const observed = new Map();
  const readbackIngredients = [];
  for (const item of ingredients) {
    const code = String(item?.internal_code || item?.material?.internal_code || item?.material?.code || '').toUpperCase();
    const materialRef = materialByCode.get(code);
    if (!materialRef || Number(item.material_id ?? item.material?.id) !== materialRef.id || observed.has(code)) {
      fail('FORMULA_READBACK_INGREDIENT_MISMATCH', 'The application formula material IDs do not match the exact sealed codes and material GET readbacks.');
    }
    const sealedIngredient = sealedFormula.ingredients.find((row) => String(row.internalCode).toUpperCase() === code);
    if (!sealedIngredient || exactKgMilli(item.quantity ?? item.required_quantity, `${code}.readback quantity`) !== exactKgMilli(sealedIngredient.quantityKg, `${code}.sealed quantity`)) {
      fail('FORMULA_READBACK_QUANTITY_MISMATCH', 'An application formula ingredient quantity differs from the sealed TEST_ONLY recipe.');
    }
    observed.set(code, true);
    readbackIngredients.push(Object.freeze({ material_id: materialRef.id, internalCode: code,
      quantity: Number(item.quantity ?? item.required_quantity), unit: String(item.unit || 'KG').toUpperCase() }));
  }
  return Object.freeze({ id: Number(formula.id), code: formula.code, isActive: true, ingredientCount: observed.size,
    batchSizeKg: 500, ingredients: Object.freeze(readbackIngredients) });
}

function assertQrBatchReadback({ batch, qrRows, areaCode, namespace, expectedQuantity } = {}) {
  const normalizedArea = String(areaCode || '').toUpperCase();
  const notes = String(batch?.notes || '');
  const rows = rowsFrom(qrRows);
  const tokens = Array.isArray(batch?.tokens) ? batch.tokens : rows;
  const qrs = tokens.map((row) => String(row?.qr_code || row?.industrialCode || row?.code || '').trim()).filter(Boolean);
  if (!Number.isInteger(Number(batch?.id)) || !['ALMACEN', 'EXTRUSION'].includes(normalizedArea) ||
      String(batch?.assigned_area?.code || batch?.area_code || '').toUpperCase() !== normalizedArea ||
      !notes.includes(FIXTURE_MARKER) || !notes.includes(namespace) || qrs.length !== expectedQuantity ||
      new Set(qrs.map((value) => value.toUpperCase())).size !== expectedQuantity ||
      tokens.some((row) => !['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(String(row?.status || '').toUpperCase()) || row?.is_active === false)) {
    fail('QR_BATCH_READBACK_MISMATCH', 'The generated QR batch does not match its exact area, TEST_ONLY namespace, or requested unique quantity.');
  }
  return Object.freeze({ id: Number(batch.id), areaCode: normalizedArea, notes, qrCodes: Object.freeze(qrs) });
}

function validateOdcCreateRequest({ body, namespace, formulaReadback, materialRefs, expectedOrderArea = 'EXTRUSION', expectedAreaId } = {}) {
  const notes = String(body?.notes || body?.observations || '');
  const items = Array.isArray(body?.items) ? body.items : [];
  if (!Number.isInteger(Number(expectedAreaId)) || Number(expectedAreaId) < 1 ||
      Number(body?.requesting_area_id) !== Number(expectedAreaId) || items.length !== 6 ||
      !notes.includes(FIXTURE_MARKER) || !notes.includes(namespace)) {
    fail('ODC_UI_REQUEST_INVALID', 'The visible ODC request must bind the TEST_ONLY namespace, six ingredients, and requesting area.');
  }
  const expected = new Map(formulaReadback.ingredients.map((ingredient) => [Number(ingredient.material_id), Number(ingredient.quantity)]));
  const seen = new Set();
  for (const row of items) {
    const materialId = Number(row.material_id);
    const quantity = Number(row.quantity);
    if (!expected.has(materialId) || seen.has(materialId) || exactKgMilli(quantity, `ODC material ${materialId}`) !== exactKgMilli(expected.get(materialId), `formula material ${materialId}`)) {
      fail('ODC_RECIPE_REQUEST_MISMATCH', 'The visible ODC request differs from the exact six sealed formula material IDs and quantities.');
    }
    seen.add(materialId);
  }
  return Object.freeze({ requestingAreaCode: String(expectedOrderArea).toUpperCase(), materialCount: seen.size, namespace });
}

function assertWipReadback({ order, expectedMaterials, namespace } = {}) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (!order?.uuid || String(order.status || '').toUpperCase() !== 'SURTIDA' || items.length !== 6) {
    fail('ODC_WIP_READBACK_INVALID', 'The ODC is not fully persisted and surtida with all six ingredient items.');
  }
  const result = [];
  for (const expected of expectedMaterials) {
    const rows = items.filter((item) => Number(item.material_id) === Number(expected.materialId));
    const item = rows.length === 1 ? rows[0] : null;
    const childQr = String(item?.child_qr?.qr_code || item?.child_qr?.industrial_code || '');
    if (!item || !childQr.toUpperCase().includes('-SN') ||
        exactKgMilli(item.requested_quantity, `ODC ${expected.internalCode} requested`) !== exactKgMilli(expected.quantityKg, `sealed ${expected.internalCode}`) ||
        !item.lote?.folio?.includes(namespace)) {
      fail('ODC_WIP_ITEM_MISMATCH', `The persisted child WIP for ${expected.internalCode} is absent or not bound to its exact TEST_ONLY receipt.`);
    }
    result.push(Object.freeze({ materialId: Number(expected.materialId), internalCode: expected.internalCode,
      quantityKg: Number(item.requested_quantity), lotId: Number(item.lote_id), folio: item.lote.folio, childQr }));
  }
  return Object.freeze(result);
}

function assertVisibleRequest({ uiOrigin, target, expectedInstanceId, request, response, method, pathPattern, namespace, fixtureBindings = [] } = {}) {
  if (uiOrigin !== UI_ORIGIN || !target?.verified || target.instanceId !== expectedInstanceId ||
      new URL(target.apiOrigin || API_ORIGIN).origin !== API_ORIGIN) {
    fail('VISIBLE_WRITE_TARGET_UNVERIFIED', 'The UI write is not bound to the exact verified loopback industrial instance.');
  }
  const url = new URL(request?.url || '');
  const route = pathPattern instanceof RegExp ? pathPattern : new RegExp(`^${String(pathPattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z0-9_]+/g, '[^/]+')}$`);
  if (url.origin !== API_ORIGIN || String(request?.method || '').toUpperCase() !== String(method).toUpperCase() ||
      !route.test(url.pathname) || Number(response?.status) < 200 || Number(response?.status) >= 300) {
    fail('VISIBLE_WRITE_ROUTE_INVALID', 'Observed UI write was outside its exact allowlist or did not return success.');
  }
  const serialized = String(request?.postData || '');
  if (namespace && !serialized.includes(namespace) && !fixtureBindings.some((binding) => serialized.includes(String(binding)))) {
    fail('VISIBLE_WRITE_PROVENANCE_MISSING', 'Observed UI write did not contain its TEST_ONLY namespace or exact previously read-back fixture identity.');
  }
  return Object.freeze({ method: String(method).toUpperCase(), path: url.pathname, status: Number(response.status), completedThroughVisibleUi: true });
}

function assertProtectedWriteOnceDestination({ storeDirectory, candidateFile, workspaceRoot, oneDriveRoot = path.join(os.homedir(), 'OneDrive') }) {
  let realStore;
  let realWorkspace;
  let realOneDrive;
  try {
    realStore = fs.realpathSync(storeDirectory);
    realWorkspace = fs.realpathSync(workspaceRoot);
    realOneDrive = fs.realpathSync(oneDriveRoot);
  }
  catch { fail('PROTECTED_STORE_UNAVAILABLE', 'The protected local QA store or workspace root is unavailable.'); }
  const resolved = path.resolve(candidateFile);
  const relativeStore = path.relative(realStore, resolved);
  const relativeWorkspace = path.relative(realWorkspace, resolved);
  const relativeOneDrive = path.relative(realOneDrive, resolved);
  let realCandidateParent;
  try { realCandidateParent = fs.realpathSync(path.dirname(resolved)); }
  catch { fail('PROTECTED_ARTIFACT_PATH_INVALID', 'Protected artifact parent directory could not be safely resolved.'); }
  const inside = (relative) => relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  if (path.dirname(resolved) !== realStore || realCandidateParent !== realStore ||
      !inside(relativeStore) || relativeStore === '' ||
      inside(relativeWorkspace) || inside(relativeOneDrive)) {
    fail('PROTECTED_ARTIFACT_OUT_OF_SCOPE', 'Provisioning evidence must remain in the protected local store, outside the repository and OneDrive.');
  }
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('PROVISIONING_ARTIFACT_ALREADY_EXISTS', 'Write-once provisioning artifact path already exists or is not a regular file.');
    fail('PROVISIONING_ARTIFACT_ALREADY_EXISTS', 'Provisioning artifact exists; it will not be overwritten.');
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (error.code !== 'ENOENT') fail('PROTECTED_ARTIFACT_PATH_INVALID', 'Provisioning artifact destination could not be safely inspected.');
  }
  return resolved;
}

function sealProvisioningDocument({ target, extensionFileSha256, runs, generatedAt = new Date().toISOString() } = {}) {
  if (!target || target.database !== TARGET_DATABASE || target.marker !== TARGET_MARKER || !UUID.test(String(target.instanceId || '')) ||
      !Array.isArray(runs) || runs.length !== RUNS.length || new Set(runs.map((run) => normalizeRunId(run.runId))).size !== RUNS.length ||
      !/^[a-f0-9]{64}$/i.test(String(extensionFileSha256 || ''))) {
    fail('PROVISIONING_DOCUMENT_INVALID', 'Provisioning report must bind RUN-01/RUN-04/RUN-05 namespaces to the verified v2 extension and exact QA instance.');
  }
  const runIds = new Set(runs.map((run) => normalizeRunId(run.runId)));
  if (RUNS.some((runId) => !runIds.has(runId))) fail('PROVISIONING_DOCUMENT_INVALID', 'Provisioning report must contain exactly RUN-01, RUN-04 and RUN-05 evidence.');
  const payload = { format: FORMAT, formatVersion: FORMAT_VERSION, status: 'READBACK_VERIFIED', testOnly: true, marker: FIXTURE_MARKER,
    target, extensionFileSha256: String(extensionFileSha256).toLowerCase(), generatedAt, runs };
  return Object.freeze({ ...payload, payloadSha256: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') });
}

function writeProvisioningDocumentOnce(file, document) {
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'EEXIST') fail('PROVISIONING_ARTIFACT_ALREADY_EXISTS', 'Write-once provisioning artifact already exists; it was not modified.');
    throw error;
  }
  const stored = fs.readFileSync(file);
  if (!stored.equals(bytes)) fail('PROVISIONING_ARTIFACT_READBACK_MISMATCH', 'Protected provisioning artifact did not match its exact write bytes.');
  return crypto.createHash('sha256').update(stored).digest('hex');
}

module.exports = {
  FORMAT, FORMAT_VERSION, FIXTURE_MARKER, TARGET_DATABASE, TARGET_MARKER, API_ORIGIN, UI_ORIGIN, RUNS,
  ProvisioningError, normalizeRunId, requireUuid, fixtureRecipeFromVerifiedExtension, fixtureRecipeForRun, createProvisioningBlueprint,
  rowsFrom, assertMaterialReadback, assertFormulaReadback, assertQrBatchReadback, validateOdcCreateRequest,
  assertWipReadback, assertVisibleRequest, assertProtectedWriteOnceDestination, sealProvisioningDocument,
  writeProvisioningDocumentOnce,
};
