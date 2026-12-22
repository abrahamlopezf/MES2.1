'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const provisioning = require('./industrial-run-provisioning-04-05.v1.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const NAMESPACE = 'TFQA-CERT-EXT-V2-20261214';
const EXTENSION_FILE_SHA256 = 'a'.repeat(64);
const EXECUTION_01 = '50F31C3B-7621-4F72-9975-5CA9DF29E101';
const EXECUTION_04 = '50F31C3B-7621-4F72-9975-5CA9DF29E104';
const EXECUTION_05 = '50F31C3B-7621-4F72-9975-5CA9DF29E105';
const INGREDIENT_CODES = ['MP-TEST_ONLY-RESIN-A', 'MP-TEST_ONLY-RESIN-B', 'MP-TEST_ONLY-RESIN-C', 'MP-TEST_ONLY-COLOR-D', 'MP-TEST_ONLY-MASTER-E', 'MP-TEST_ONLY-ADDITIVE-F'];
const QUANTITIES = [337.8, 100, 50, 2, 6, 4.2];

function v2Fixture({ quantities = QUANTITIES, codes = INGREDIENT_CODES } = {}) {
  const materials = codes.map((internal_code, index) => ({
    internal_code,
    name: `TEST_ONLY synthetic material ${index + 1}`,
    description: `${NAMESPACE}; TEST_ONLY synthetic raw material`,
    unit_code: 'KG',
    is_active: true,
  }));
  const formulas = ['A', 'B'].map((suffix) => ({
    suffix,
    code: `F-EXT-CUSTOM-TESTONLY-V2-ORCH-${suffix}`,
    name: `TEST_ONLY v2 six-ingredient mix ${suffix}`,
    batch_size_kg: 500,
    ingredients: codes.map((internal_code, index) => ({ internal_code, quantity: quantities[index], unit: 'KG' })),
  }));
  const document = {
    status: 'SEALED',
    target: { database: provisioning.TARGET_DATABASE, host: '127.0.0.1', port: 5432, marker: provisioning.TARGET_MARKER, instanceId: INSTANCE_ID },
    extensionEvidence: { namespace: NAMESPACE, catalogScope: { references: { familyId: 26 } },
      fixtureCatalog: { fixtureClass: 'TEST_ONLY', namespace: NAMESPACE, records: { materials, formulas } } },
    finalOperatingFingerprint: { fingerprintVersion: 3, globalMasterDataSha256: 'f'.repeat(64) },
  };
  return { document, fileSha256: EXTENSION_FILE_SHA256 };
}

test('v2 extension extraction binds six exact MP- materials to a 500 KG recipe', () => {
  const recipe = provisioning.fixtureRecipeForRun(v2Fixture(), 'RUN-04', INSTANCE_ID);
  assert.equal(recipe.namespace, NAMESPACE);
  assert.equal(recipe.formula.ingredients.length, 6);
  assert.equal(recipe.formula.ingredients.reduce((sum, row) => sum + row.quantityKg, 0), 500);
  assert.equal(recipe.materials.every((row) => row.internal_code.startsWith('MP-')), true);
  const run05Recipe = provisioning.fixtureRecipeForRun(v2Fixture(), 'RUN-05', INSTANCE_ID);
  const run01Recipe = provisioning.fixtureRecipeForRun(v2Fixture(), 'RUN-01', INSTANCE_ID);
  const run01 = provisioning.createProvisioningBlueprint({ runId: 'RUN-01', executionKey: EXECUTION_01, recipe: run01Recipe });
  const run04 = provisioning.createProvisioningBlueprint({ runId: 'RUN-04', executionKey: EXECUTION_04, recipe });
  const run05 = provisioning.createProvisioningBlueprint({ runId: 'RUN-05', executionKey: EXECUTION_05, recipe: run05Recipe, containerCount: 2 });
  assert.equal(run04.containerCount, 1);
  assert.equal(run01.containerCount, 1);
  assert.notEqual(run01.namespace, run04.namespace);
  assert.equal(run01.receipts.map((row) => row.internalCode).join(','), run04.receipts.map((row) => row.internalCode).join(','));
  assert.deepEqual(run01.receipts.map((row) => row.quantityKg), recipe.ingredients.map((row) => row.quantityKg));
  assert.equal(run04.receipts.reduce((sum, row) => sum + row.quantityKg, 0), 500);
  assert.equal(run05.containerCount, 2);
  assert.equal(run05.namespace.endsWith(EXECUTION_05), true);
});

test('v2 extension fails closed on non-MP/TF16 material, missing ingredient, or unbalanced recipe', () => {
  const badCode = [...INGREDIENT_CODES];
  badCode[0] = 'TF16-LEGACY-001';
  assert.throws(() => provisioning.fixtureRecipeFromVerifiedExtension(v2Fixture({ codes: badCode }), INSTANCE_ID), { code: 'V2_RUN_MATERIAL_CONTRACT_INVALID' });
  assert.throws(() => provisioning.fixtureRecipeFromVerifiedExtension(v2Fixture({ quantities: [337.8, 100, 50, 2, 6, 4.199] }), INSTANCE_ID), { code: 'V2_RUN_MASS_BALANCE_INVALID' });
  const unsealedTarget = v2Fixture();
  unsealedTarget.document.target.instanceId = '11111111-1111-4111-8111-111111111111';
  assert.throws(() => provisioning.fixtureRecipeFromVerifiedExtension(unsealedTarget, INSTANCE_ID), { code: 'V2_TARGET_MISMATCH' });
});

test('material and formula application readbacks require the sealed family, effective classifier, unit, code, and quantity', () => {
  const recipe = provisioning.fixtureRecipeForRun(v2Fixture(), 'RUN-04', INSTANCE_ID);
  const refs = recipe.materials.map((material, index) => provisioning.assertMaterialReadback({
    sealedMaterial: material,
    sealedFamilyId: recipe.sealedFamilyId,
    namespace: NAMESPACE,
    rows: [{ id: index + 101, internal_code: material.internal_code, name: material.name, description: material.description, family_id: 26,
      base_unit: { code: 'KG' }, is_active: true }],
  }));
  const formulaReadback = provisioning.assertFormulaReadback({
    sealedFormula: recipe.formula,
    materialRefs: refs,
    payload: { data: [{ id: 71, code: recipe.formula.code, is_active: true, batch_size_kg: 500,
      ingredients: recipe.formula.ingredients.map((ingredient, index) => ({ material_id: refs[index].id, internal_code: ingredient.internalCode,
        quantity: ingredient.quantityKg, unit: 'KG' })) }] },
  });
  assert.equal(formulaReadback.ingredientCount, 6);
  assert.throws(() => provisioning.assertMaterialReadback({
    sealedMaterial: recipe.materials[0], sealedFamilyId: recipe.sealedFamilyId, namespace: NAMESPACE,
    rows: [{ id: 101, internal_code: recipe.materials[0].internal_code, description: `${NAMESPACE} TEST_ONLY`, family_id: 18, base_unit: { code: 'KG' } }],
  }), { code: 'MATERIAL_READBACK_CONTRACT_MISMATCH' });
  assert.throws(() => provisioning.assertMaterialReadback({
    sealedMaterial: recipe.materials[0], sealedFamilyId: recipe.sealedFamilyId, namespace: NAMESPACE,
    rows: [{ id: 101, internal_code: recipe.materials[0].internal_code, description: `${NAMESPACE} TEST_ONLY`, family_id: 43, base_unit: { code: 'KG' } }],
  }), { code: 'MATERIAL_READBACK_CONTRACT_MISMATCH' });
  assert.throws(() => provisioning.assertFormulaReadback({ sealedFormula: recipe.formula, materialRefs: refs,
    payload: { data: [{ id: 71, code: recipe.formula.code, is_active: true, batch_size_kg: 500, ingredients: [] }] } }), { code: 'FORMULA_READBACK_MISMATCH' });
});

test('QR batches must be unique, namespaced, and assigned to the exact permitted area', () => {
  const batch = { id: 19, notes: `[TEST_ONLY:${NAMESPACE}]`, assigned_area: { code: 'ALMACEN' },
    tokens: [{ qr_code: 'ALM-TEST-A', status: 'UNASSIGNED' }, { qr_code: 'ALM-TEST-B', status: 'UNASSIGNED' }] };
  assert.deepEqual(provisioning.assertQrBatchReadback({ batch, areaCode: 'ALMACEN', namespace: NAMESPACE, expectedQuantity: 2 }), {
    id: 19, areaCode: 'ALMACEN', notes: `[TEST_ONLY:${NAMESPACE}]`, qrCodes: ['ALM-TEST-A', 'ALM-TEST-B'],
  });
  assert.throws(() => provisioning.assertQrBatchReadback({ batch: { ...batch, assigned_area: { code: 'TELARES' } }, areaCode: 'ALMACEN', namespace: NAMESPACE, expectedQuantity: 2 }), { code: 'QR_BATCH_READBACK_MISMATCH' });
});

test('ODC visible request must exactly match the six formula materials, area, quantities, and namespace', () => {
  const recipe = provisioning.fixtureRecipeForRun(v2Fixture(), 'RUN-04', INSTANCE_ID);
  const refs = recipe.materials.map((material, index) => ({ id: index + 101, internalCode: material.internal_code }));
  const formula = provisioning.assertFormulaReadback({ sealedFormula: recipe.formula, materialRefs: refs,
    payload: { data: [{ id: 71, code: recipe.formula.code, is_active: true, batch_size_kg: 500,
      ingredients: recipe.formula.ingredients.map((ingredient, index) => ({ material_id: refs[index].id, internal_code: ingredient.internalCode, quantity: ingredient.quantityKg, unit: 'KG' })) }] } });
  const body = { requesting_area_id: 2, notes: `[TEST_ONLY:${NAMESPACE}] v2 fixture`, items: formula.ingredients.map((row) => ({ material_id: row.material_id, quantity: row.quantity })) };
  assert.equal(provisioning.validateOdcCreateRequest({ body, namespace: NAMESPACE, formulaReadback: formula, materialRefs: refs, expectedAreaId: 2 }).materialCount, 6);
  assert.throws(() => provisioning.validateOdcCreateRequest({ body: { ...body, requesting_area_id: 1 }, namespace: NAMESPACE,
    formulaReadback: formula, materialRefs: refs, expectedAreaId: 2 }), { code: 'ODC_UI_REQUEST_INVALID' });
  assert.throws(() => provisioning.validateOdcCreateRequest({ body: { ...body, notes: 'no marker' }, namespace: NAMESPACE,
    formulaReadback: formula, materialRefs: refs, expectedAreaId: 2 }), { code: 'ODC_UI_REQUEST_INVALID' });
});

test('WIP readback requires all six persisted child QRs and exact namespaced FIFO source lots', () => {
  const expectedMaterials = INGREDIENT_CODES.map((internalCode, index) => ({ materialId: index + 101, internalCode, quantityKg: QUANTITIES[index] }));
  const order = { uuid: 'order-uuid', status: 'SURTIDA', items: expectedMaterials.map((row, index) => ({
    material_id: row.materialId, requested_quantity: row.quantityKg, lote_id: index + 11,
    lote: { folio: `TFQA-ORCH-V1-RUN04-${EXECUTION_04}-RECEIPT-${index + 1}`, qr_code: { qr_code: `ALM-${index + 1}` } },
    child_qr: { qr_code: `ALM-${index + 1}-SN` },
  })) };
  assert.equal(provisioning.assertWipReadback({ order, expectedMaterials, namespace: `TFQA-ORCH-V1-RUN04-${EXECUTION_04}` }).length, 6);
  assert.throws(() => provisioning.assertWipReadback({ order: { ...order, items: order.items.slice(0, 5) }, expectedMaterials, namespace: `TFQA-ORCH-V1-RUN04-${EXECUTION_04}` }), { code: 'ODC_WIP_READBACK_INVALID' });
});

test('visible write validator rejects wrong origin, route, status, and missing fixture identity', () => {
  const good = { uiOrigin: provisioning.UI_ORIGIN, target: { verified: true, instanceId: INSTANCE_ID }, expectedInstanceId: INSTANCE_ID,
    request: { url: `${provisioning.API_ORIGIN}/api/reception`, method: 'POST', postData: `folio=${NAMESPACE}` },
    response: { status: 201 }, method: 'POST', pathPattern: '/api/reception', namespace: NAMESPACE };
  assert.equal(provisioning.assertVisibleRequest(good).completedThroughVisibleUi, true);
  assert.throws(() => provisioning.assertVisibleRequest({ ...good, uiOrigin: 'http://127.0.0.1:5173' }), { code: 'VISIBLE_WRITE_TARGET_UNVERIFIED' });
  assert.throws(() => provisioning.assertVisibleRequest({ ...good, request: { ...good.request, url: `${provisioning.API_ORIGIN}/api/reception/elsewhere` } }), { code: 'VISIBLE_WRITE_ROUTE_INVALID' });
  assert.throws(() => provisioning.assertVisibleRequest({ ...good, response: { status: 500 } }), { code: 'VISIBLE_WRITE_ROUTE_INVALID' });
  assert.throws(() => provisioning.assertVisibleRequest({ ...good, request: { ...good.request, postData: 'folio=unscoped' } }), { code: 'VISIBLE_WRITE_PROVENANCE_MISSING' });
});

test('provisioning evidence is separate, target-bound, write-once, and never a final run binding', () => {
  const document = provisioning.sealProvisioningDocument({
    target: { database: provisioning.TARGET_DATABASE, marker: provisioning.TARGET_MARKER, instanceId: INSTANCE_ID },
    extensionFileSha256: EXTENSION_FILE_SHA256,
    runs: [{ runId: 'RUN-01' }, { runId: 'RUN-04' }, { runId: 'RUN-05' }],
  });
  assert.equal(document.format, provisioning.FORMAT);
  assert.equal(document.status, 'READBACK_VERIFIED');
  assert.equal(typeof document.payloadSha256, 'string');
  assert.equal(Object.hasOwn(document, 'bindings'), false);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-provisioning-contract-'));
  try {
    const store = path.join(tempRoot, 'protected');
    fs.mkdirSync(store);
    const workspace = path.join(tempRoot, 'workspace');
    fs.mkdirSync(workspace);
    const candidate = path.join(store, 'industrial-run-provisioning.v1.json');
    assert.equal(provisioning.assertProtectedWriteOnceDestination({ storeDirectory: store, candidateFile: candidate, workspaceRoot: workspace }), candidate);
    const hash = provisioning.writeProvisioningDocumentOnce(candidate, document);
    assert.equal(hash.length, 64);
    assert.throws(() => provisioning.assertProtectedWriteOnceDestination({ storeDirectory: store, candidateFile: candidate, workspaceRoot: workspace }), { code: 'PROVISIONING_ARTIFACT_ALREADY_EXISTS' });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
