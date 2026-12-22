'use strict';

// Append-only v3 TEST_ONLY catalog extension. Importing this module is
// local-only: it never connects to PostgreSQL and never edits the sealed v2.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const v2 = require('./industrial-certification-baseline-extension.v2.cjs');
const scenarioFixtures = require('./industrial-scenario-fixtures.v1.cjs');
const admin = require('./apply-admin');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');

const CONTRACT_VERSION = 3;
const EXTENSION_FORMAT = 'traceflow-qa-industrial-operating-master-data-baseline-extension-chain';
const EXTENSION_FILE_NAME = 'master-data-baseline-v3-operational-extension-v3.json';
// The first committed v3 artifact was sealed while PostgreSQL timestamps were
// Date objects. Its exact published bytes are pinned independently here.
const LEGACY_V3_FILE_SHA256 = '74d02e897094692068fd1134246ad30bf5c0ac89423f32bf94ddccb1537a4228';
const EXECUTION_KEY_PATTERN = /^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/i;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const INSERT_TABLE_ALLOWLIST = Object.freeze(['material_codes', 'materials', 'formulas', 'formula_ingredients',
  'extrusoras_formulas', 'pti_products', 'production_boms', 'production_bom_items', 'looms']);
const EXPECTED_TABLE_DELTAS = Object.freeze(Object.fromEntries(MASTER_DATA_TABLES.map(({ table }) => [table,
  ({ material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
    extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1 })[table] || 0])));
const HASH = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadSha256(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return HASH(Buffer.from(canonicalJson(payload), 'utf8'));
}

function sealExtension(document) {
  const payload = JSON.parse(JSON.stringify(document));
  delete payload.artifactSeal;
  return { ...payload, artifactSeal: { algorithm: 'sha256', payloadSha256: payloadSha256(payload) } };
}

function verifyExtensionSeal(document) {
  return document?.artifactSeal?.algorithm === 'sha256' &&
    HASH_PATTERN.test(String(document.artifactSeal.payloadSha256 || '')) &&
    document.artifactSeal.payloadSha256 === payloadSha256(document);
}

function restorePinnedLegacyV3Document(bytes) {
  if (HASH(bytes) !== LEGACY_V3_FILE_SHA256) {
    fail('V3_LEGACY_FILE_HASH_MISMATCH', 'Legacy v3 compatibility requires the exact independently pinned file bytes.');
  }
  const document = JSON.parse(bytes.toString('utf8'));
  if (document.format !== EXTENSION_FORMAT || document.contractVersion !== CONTRACT_VERSION || document.status !== 'SEALED') {
    fail('V3_LEGACY_FORMAT_INVALID', 'Pinned legacy v3 artifact has an unexpected format.');
  }
  let count = 0;
  for (const rows of Object.values(document.extensionEvidence?.insertedRecords || {})) {
    if (!Array.isArray(rows)) fail('V3_LEGACY_RECORDS_INVALID', 'Pinned legacy v3 records must be arrays.');
    for (const row of rows) for (const column of ['created_at', 'updated_at']) {
      const value = row[column];
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
        fail('V3_LEGACY_TIMESTAMP_INVALID', 'Pinned legacy v3 timestamps must be canonical ISO dates.');
      }
      row[column] = new Date(value);
      count += 1;
    }
  }
  if (count !== 154 || !verifyExtensionSeal(document)) {
    fail('V3_LEGACY_SEAL_INVALID', 'Pinned legacy v3 artifact does not reproduce its original seal.');
  }
  return document;
}

function normalizeExecutionKey(value) {
  const key = String(value || '').trim().toUpperCase();
  if (!EXECUTION_KEY_PATTERN.test(key)) fail('RUN06_EXECUTION_KEY_INVALID', 'RUN-06 v3 requires the UUID already sealed in the v2 fixture catalog.');
  return key;
}

function getRun06V2References(parentDocument) {
  const evidence = parentDocument?.extensionEvidence;
  const catalog = evidence?.fixtureCatalog;
  const scope = evidence?.catalogScope || {};
  const ids = scope.insertedRecordIds || {};
  const references = scope.references || {};
  const formulas = catalog?.formulas || [];
  const formulaBySuffix = (suffix) => formulas.find((row) => row?.suffix === suffix);
  const formulaIds = ids.formulaIds?.map(Number) || [];
  const formulaA = formulaBySuffix('A');
  const formulaB = formulaBySuffix('B');
  const formulaC = formulaBySuffix('C');
  const sourceExtruderId = Number(scope.run07?.extruderId ?? references.extruderId);
  const destinationExtruderId = Number(scope.run06?.destinationExtruderId ?? references.run06DestinationExtruderId);
  const familyId = Number(references.familyId);
  const unitId = Number(references.unitId);
  if (!catalog || catalog.fixtureClass !== 'TEST_ONLY' || !formulaA || !formulaB || !formulaC ||
      formulaIds.length !== 3 || formulaIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      !Number.isSafeInteger(sourceExtruderId) || sourceExtruderId <= 0 ||
      !Number.isSafeInteger(destinationExtruderId) || destinationExtruderId <= 0 || sourceExtruderId === destinationExtruderId ||
      formulaA.extruder_assignment_mode !== 'FIXED' || canonicalJson(formulaA.allowedExtruderMachineNumbers) !== canonicalJson([2]) ||
      formulaB.extruder_assignment_mode !== 'FIXED' || canonicalJson(formulaB.allowedExtruderMachineNumbers) !== canonicalJson([2]) ||
      formulaC.extruder_assignment_mode !== 'FIXED' || canonicalJson(formulaC.allowedExtruderMachineNumbers) !== canonicalJson([2, 4]) ||
      Number(formulaA.batch_size_kg) !== 500 || Number(formulaB.batch_size_kg) !== 500 || Number(formulaC.batch_size_kg) !== 500 ||
      !String(formulaC.code || '').startsWith('F-EXT-CUSTOM-TESTONLY-RUN06C-') ||
      !Number.isSafeInteger(familyId) || familyId <= 0 || !Number.isSafeInteger(unitId) || unitId <= 0 ||
      scope.run06?.requiresPti !== false) {
    fail('V2_CATALOG_PARENT_INVALID', 'Sealed v2 formula A/B/C, machine allowlists, family/unit references, or run scopes differ.');
  }
  if (![formulaA, formulaB, formulaC].every((formula) => Array.isArray(formula.ingredients) && formula.ingredients.length === 6 &&
      formula.ingredients.reduce((sum, row) => sum + Number(row.quantity), 0) === 500)) {
    fail('V2_RECIPE_PARENT_INVALID', 'Each sealed v2 source recipe must retain its original six 500 kg ingredient quantities.');
  }
  return Object.freeze({
    fixtureNamespace: catalog.namespace,
    executionKey: normalizeExecutionKey(catalog.executionKey),
    v2FormulaIds: Object.freeze({ A: formulaIds[0], B: formulaIds[1], C: formulaIds[2] }),
    v2FormulaCodes: Object.freeze({ A: formulaA.code, B: formulaB.code, C: formulaC.code }),
    v2FormulaId: formulaIds[2],
    v2FormulaCode: formulaC.code,
    materialIds: Object.freeze((ids.materialIds || []).map(Number)),
    sourceExtruderId,
    destinationExtruderId,
    extruderIdsByMachineNumber: Object.freeze({ 2: sourceExtruderId, 4: destinationExtruderId }),
    sourceExtruderCode: 'EXT-02',
    destinationExtruderCode: 'EXT-04',
    familyId,
    unitId,
    formulas: Object.freeze({ A: formulaA, B: formulaB, C: formulaC }),
    run07Measurements: catalog.run07?.syntheticMeasurementContract,
  });
}

function makeSyntheticMaterialRows({ token, namespace, runId, labels, startIndex }) {
  return labels.map((label, index) => {
    const ordinal = String(startIndex + index + 1).padStart(3, '0');
    return Object.freeze({
      index: startIndex + index + 1,
      scenario: runId,
      materialCode: `TESTONLY-MP-${runId}-${token}-${ordinal}`,
      internal_consecutive: ordinal,
      internal_code: `MP-TEST-ONLY-${runId}-${token}-${ordinal}`,
      name: `TEST_ONLY ${runId} ${label} ${ordinal}`,
      description: `${namespace}; independent raw material fixture for ${runId}; no client equivalence, customer identity, or physical lot claim.`,
      traceability_level: 'LOT',
      status: 'ACTIVE',
      is_active: true,
    });
  });
}

function makeSyntheticFormula({ parentFormula, code, name, color, batchSizeKg, namespace, materialRows, allowedMachines, formulaIdKey }) {
  const scale = Number(batchSizeKg) / Number(parentFormula.batch_size_kg);
  const ingredients = parentFormula.ingredients.map((source, index) => {
    const quantity = Number((Number(source.quantity) * scale).toFixed(3));
    return Object.freeze({ materialIndex: materialRows[index].index, internal_code: materialRows[index].internal_code,
      quantity, percentage: Number((quantity * 100 / batchSizeKg).toFixed(4)), unit: 'KG' });
  });
  return Object.freeze({ formulaIdKey, code, name, color, description: `${namespace}; TEST_ONLY synthetic ${name} recipe. Color ${color} is an explicit fixture label only; not a client recipe or production standard.`,
    batch_size_kg: batchSizeKg, expected_yield_pieces: batchSizeKg, expected_yield_kg: batchSizeKg,
    allowedExtruderMachineNumbers: Object.freeze([...allowedMachines]), extruder_assignment_mode: 'FIXED',
    cost_index: 1, is_active: true, ingredients: Object.freeze(ingredients) });
}

function makeSyntheticPti({ formulaKey, formulaIdKey, formulaCode, color, token, namespace, sourceExtruderId,
  codeOverride, nameOverride, unitWeightKg = 1, emptySpoolWeightKg = 0.1,
  unitWeightIncludesSpoolTare = true, telaresSubareaCode = 'TR', extrusionMachineNumber = 2 }) {
  const codeSuffix = { A: 'RUN07_A', B: 'RUN07_B', C: 'RUN06_C' }[formulaKey];
  return Object.freeze({
    formulaKey,
    formulaIdKey,
    formulaCode,
    code: codeOverride || `TEST_ONLY_${codeSuffix}_PTI_${color}_${token}`,
    name: nameOverride || `TEST_ONLY ${formulaKey === 'C' ? 'RUN-06' : 'RUN-07'} ${color} PTI ${token}`,
    specifications: `${namespace}; TEST_ONLY synthetic PTI identity. Color, tape profile, unit weight and tare are synthetic and are not production specifications or physical measurements.`,
    extrusion_machine_number: extrusionMachineNumber,
    extrusion_machine_id: sourceExtruderId,
    telares_subarea_code: telaresSubareaCode,
    tape_type: 'TEST_ONLY_TAPE',
    color,
    denier: 100,
    tape_count: 1,
    tape_count_tolerance: 0,
    tape_width_mm: 1,
    transformed_cost_index: 1,
    unit_weight_kg: unitWeightKg,
    empty_spool_weight_kg: emptySpoolWeightKg,
    unit_weight_includes_spool_tare: unitWeightIncludesSpoolTare,
    unit_price: 0,
    material_id: null,
    is_active: true,
    physicalEvidence: false,
    provenance: 'TEST_ONLY_SYNTHETIC',
  });
}

function buildRun06FixtureCatalog(parentDocument) {
  const refs = getRun06V2References(parentDocument);
  const token = refs.executionKey.replace(/-/g, '').slice(0, 12);
  const namespace = `${refs.fixtureNamespace}-RUNS-06-07-COLOR-ISOLATED-V3`;
  const run17Plan = scenarioFixtures.buildFixturePlan('RUN-17', `${token}RUN17`);
  const run20Plan = scenarioFixtures.buildFixturePlan('RUN-20', `${token}RUN20`);
  // The sealed V3 parent predates the V8 provenance and parent-ID bindings.
  // Keep its exact legacy scenario projection here; the separate V9 RUN-20
  // plan carries the newer TEST_ONLY provenance and V8 references.
  const run20Fixture = structuredClone(run20Plan.fixtureValues);
  delete run20Fixture.sourceRoll.measurementSource;
  delete run20Fixture.specification.coatingGrammageProvenance;
  for (const material of run20Fixture.specification.materials) delete material.quantitySource;
  delete run20Fixture.sourcePti.weightProvenance;
  run20Fixture.sourcePti.formulaRef = 'PARENT_V3.RUN20.formula.code';
  delete run20Fixture.sourcePti.formulaIdRef;
  delete run20Fixture.sourcePti.parentPtiCodeRef;
  delete run20Fixture.sourcePti.parentPtiIdRef;
  for (const output of run20Fixture.outputs) delete output.measurementProvenance;
  delete run20Fixture.recipeWip.quantitySource;
  delete run20Fixture.scrapMetersSource;
  delete run20Fixture.scrapWeightProvenance;
  if (run17Plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || run20Plan.status !== 'READY_FOR_TARGET_PREFLIGHT' ||
      run17Plan.fixtureValues?.testOnly !== true || run20Plan.fixtureValues?.testOnly !== true) {
    fail('V3_SCENARIO_PLAN_INVALID', 'RUN-17/RUN-20 static catalog rows require the versioned TEST_ONLY fixture contracts.');
  }
  const labels = ['Resina base A', 'Resina base B', 'Concentrado azul', 'Concentrado negro', 'Aditivo de proceso', 'Estabilizante'];
  const run06Materials = makeSyntheticMaterialRows({ token, namespace, runId: 'RUN06', labels, startIndex: 0 });
  const run07Materials = makeSyntheticMaterialRows({ token, namespace, runId: 'RUN07', labels, startIndex: 6 });
  const run17Materials = makeSyntheticMaterialRows({ token, namespace, runId: 'RUN17', labels, startIndex: 12 });
  const materials = Object.freeze([...run06Materials, ...run07Materials, ...run17Materials]);
  const sourceQueueSnapshot = Object.freeze({
    batchSizeKg: 250,
    inputKg: 250,
    goodOutputKg: Number(refs.run07Measurements?.initialQueueMassBalance?.goodOutputKg),
    productionScrapKg: Number(refs.run07Measurements?.initialQueueMassBalance?.productionScrapKg),
    remainingKg: Number(refs.run07Measurements?.initialQueueMassBalance?.remainingKg),
  });
  const formulaA = makeSyntheticFormula({ parentFormula: refs.formulas.A, code: `F-EXT-CUSTOM-TESTONLY-RUN07A-AZUL-${token}`,
    name: `TEST_ONLY RUN-07 Azul fórmula A ${token}`, color: 'AZUL', batchSizeKg: 250, namespace,
    materialRows: run07Materials, allowedMachines: [2], formulaIdKey: 'run07Source' });
  const formulaB = makeSyntheticFormula({ parentFormula: refs.formulas.B, code: `F-EXT-CUSTOM-TESTONLY-RUN07B-VERDE-${token}`,
    name: `TEST_ONLY RUN-07 Verde fórmula B ${token}`, color: 'VERDE', batchSizeKg: 250, namespace,
    materialRows: run07Materials, allowedMachines: [2], formulaIdKey: 'run07Target' });
  const formulaC = makeSyntheticFormula({ parentFormula: refs.formulas.C, code: `F-EXT-CUSTOM-TESTONLY-RUN06C-AZUL-${token}`,
    name: `TEST_ONLY RUN-06 Azul fórmula C ${token}`, color: 'AZUL', batchSizeKg: 500, namespace,
    materialRows: run06Materials, allowedMachines: [2, 4], formulaIdKey: 'run06' });
  const formulaRun17 = makeSyntheticFormula({ parentFormula: refs.formulas.C, code: `F-EXT-CUSTOM-TESTONLY-RUN17-AZUL-${token}`,
    name: `TEST_ONLY RUN-17 Azul fórmula ${token}`, color: 'AZUL', batchSizeKg: 500, namespace,
    materialRows: run17Materials, allowedMachines: [2], formulaIdKey: 'run17Scanned' });
  const formulaRows = Object.freeze([formulaA, formulaB, formulaC, formulaRun17]);
  const ptiA = makeSyntheticPti({ formulaKey: 'A', formulaIdKey: 'run07Source', formulaCode: formulaA.code, color: 'AZUL', token, namespace, sourceExtruderId: refs.sourceExtruderId });
  const ptiB = makeSyntheticPti({ formulaKey: 'B', formulaIdKey: 'run07Target', formulaCode: formulaB.code, color: 'VERDE', token, namespace, sourceExtruderId: refs.sourceExtruderId });
  const ptiC = makeSyntheticPti({ formulaKey: 'C', formulaIdKey: 'run06', formulaCode: formulaC.code, color: 'AZUL', token, namespace, sourceExtruderId: refs.sourceExtruderId });
  const run17PtiBase = { formulaCode: formulaRun17.code, formulaIdKey: 'run17Scanned', color: 'AZUL', token,
    namespace: run17Plan.namespace, sourceExtruderId: refs.sourceExtruderId, telaresSubareaCode: 'TELARES_ROLLO',
    unitWeightKg: 0.5, emptySpoolWeightKg: 0.05, unitWeightIncludesSpoolTare: false };
  const ptiRun17Scanned = makeSyntheticPti({ ...run17PtiBase, formulaKey: 'RUN17_SCANNED',
    extrusionMachineNumber: 2, sourceExtruderId: refs.sourceExtruderId,
    codeOverride: run17Plan.fixtureValues.scannedPti.code, nameOverride: `TEST_ONLY RUN-17 scanned PTI ${token}` });
  const ptiRun17Compatible = makeSyntheticPti({ ...run17PtiBase, formulaKey: 'RUN17_COMPATIBLE', formulaIdKey: null, formulaCode: null,
    codeOverride: run17Plan.fixtureValues.compatiblePti.code, nameOverride: `TEST_ONLY RUN-17 compatible BOM PTI ${token}` });
  const ptiProducts = Object.freeze([ptiA, ptiB, ptiC, ptiRun17Scanned, ptiRun17Compatible]);
  const run17Bom = Object.freeze({ code: run17Plan.fixtureValues.bom.code,
    name: `TEST_ONLY RUN-17 incompatibility BOM ${token}`,
    description: `${run17Plan.namespace}; TEST_ONLY control BOM includes only its compatible PTI; the scanned PTI remains excluded.`,
    subareaNomenclature: 'TR', product_kind: 'ROLLO_TELA', output_color: 'AZUL',
    output_width_value: 150, output_width_unit: 'CM', target_width_cm: 150,
    target_weight_g_per_m: 5, output_weight_kg: 0.5, output_product_name: `TEST_ONLY RUN-17 roll ${token}`,
    expected_output_quantity: 1, expected_output_unit: 'ROLLO', standard_output_meters: 100,
    default_route: ['TELARES', 'LAMINADO'], allowed_routes: [['TELARES', 'LAMINADO']],
    fabric_type: 'TUBULAR', tape_color: 'AZUL', is_provisional: false, is_active: true });
  const run17BomItem = Object.freeze({ role: 'URDIMBRE', ptiCode: ptiRun17Compatible.code, material_id: null,
    ratio_percentage: 100, consumption_g_per_m: 5, consumption_per_meter: null,
    consumption_per_meter_unit: 'KG', required_quantity: 0.5, required_unit: 'KG',
    notes: `${run17Plan.namespace}; only the compatible TEST_ONLY PTI is in the selected BOM.` });
  const run17Loom = Object.freeze({ code: run17Plan.fixtureValues.access.loomRef,
    name: `TEST_ONLY RUN-17 loom ${token}`, model: 'TEST_ONLY', type: 'CIRCULAR', rpm: 1,
    status: 'DISPONIBLE', subareaNomenclature: 'TR', loom_number: null, creel_capacity_spools: 100,
    current_spools_count: 0, current_wip_kg: 0, total_rolls_produced: 0,
    specifications: `${run17Plan.namespace}; empty TEST_ONLY loom for the negative compatibility test.`,
    supportedPtiCodes: [ptiRun17Scanned.code, ptiRun17Compatible.code], supportedBomCode: run17Bom.code, is_active: true });
  const ingredients = formulaRows.flatMap((formula) => formula.ingredients.map((ingredient) => Object.freeze({
    formulaKey: formula.formulaIdKey, ...ingredient,
  })));
  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    fixtureClass: 'TEST_ONLY',
    testOnly: true,
    physicalEvidence: false,
    executionKey: refs.executionKey,
    namespace,
    fixtureNamespace: namespace,
    parentV2ExtensionFile: v2.EXTENSION_FILE_NAME,
    insertTableAllowlist: [...INSERT_TABLE_ALLOWLIST],
    materials,
    formulas: formulaRows,
    ingredients: Object.freeze(ingredients),
    ptiProducts,
    run17: Object.freeze({ status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureId: run17Plan.fixtureId,
      executionKey: run17Plan.executionKey, fixtureNamespace: run17Plan.namespace,
      scenarioValues: run17Plan.fixtureValues, formula: formulaRun17, scannedPti: ptiRun17Scanned, compatiblePti: ptiRun17Compatible,
      bom: run17Bom, bomItem: run17BomItem, loom: run17Loom }),
    run20: Object.freeze({ status: 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX', fixtureId: run20Plan.fixtureId,
      executionKey: run20Plan.executionKey, fixtureNamespace: run20Plan.namespace, scenarioValues: run20Fixture,
      reason: 'Existing active specification is not TEST_ONLY or compatible; no RUN-20 rows are inserted by v3.' }),
    run06: Object.freeze({
      status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: namespace,
      parentV2FormulaId: refs.v2FormulaIds.C, parentV2FormulaCode: refs.v2FormulaCodes.C,
      formula: formulaC, pti: { ...ptiC, formula_id: null },
      sourceExtruderId: refs.sourceExtruderId, destinationExtruderId: refs.destinationExtruderId,
      sourceExtruderCode: refs.sourceExtruderCode, destinationExtruderCode: refs.destinationExtruderCode,
      allowedExtruderIds: [refs.sourceExtruderId, refs.destinationExtruderId], requiresPtiForTransfer: false,
      requiresPtiForVisiblePreparation: true, outputColor: 'AZUL', ingredientInternalCodes: run06Materials.map((row) => row.internal_code),
      materialFamilyId: refs.familyId, unitId: refs.unitId,
    }),
      run07: Object.freeze({
      status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: namespace,
        executionKey: refs.executionKey,
      extruderId: refs.sourceExtruderId, extruderCode: refs.sourceExtruderCode,
      source: Object.freeze({ formula: formulaA, pti: { ...ptiA, formula_id: null }, batchSizeKg: 250, containerCount: 1 }),
      target: Object.freeze({ formula: formulaB, pti: { ...ptiB, formula_id: null }, batchSizeKg: 250, containerCount: 1 }),
      materialInternalCodes: run07Materials.map((row) => row.internal_code),
      queueingPrerequisites: Object.freeze({
        sourceContainerCount: 1, targetContainerCount: 1, sourceAndTargetUseSeparateContainers: true,
        rackRequiredForExtrusion: false, generatedBy: 'RUN07 visible TEST_ONLY provisioner',
      }),
      syntheticMeasurementContract: Object.freeze({
        ...refs.run07Measurements,
        sourceQueueSnapshot,
        sourceProduction: Object.freeze({ physicalEvidence: false, provenance: 'TEST_ONLY_SYNTHETIC',
          ptiUnitWeightKg: 1, pieces: 200, netWeightKg: 200, estimatedScrapWeightKg: 10,
          scrapReason: 'DESPERDICIO_OPERATIVO', rackCapacityPieces: 100, rackCount: 2 }),
      }),
    }),
    materialFamilyId: refs.familyId,
    unitId: refs.unitId,
    expectedInsertCounts: { material_codes: 18, materials: 18, formulas: 4, formula_ingredients: 24,
      extrusoras_formulas: 5, pti_products: 5, production_boms: 1, production_bom_items: 1, looms: 1 },
    parentV2FinalFingerprint: parentDocument.finalOperatingFingerprint,
  });
}

function assertRun06FixtureCatalog(catalog, parentDocument) {
  const expected = buildRun06FixtureCatalog(parentDocument);
  if (!catalog || canonicalJson(catalog) !== canonicalJson(expected)) {
    const mismatched = catalog && typeof catalog === 'object'
      ? [...new Set([...Object.keys(catalog), ...Object.keys(expected)])].filter((key) => canonicalJson(catalog[key]) !== canonicalJson(expected[key]))
      : ['<catalog>'];
    fail('RUN06_V3_FIXTURE_CATALOG_INVALID', `RUN-06/07 v3 catalog differs from its exact independent TEST_ONLY materials, color formulas, PTIs, ingredients, or compatibility rows (${mismatched.join(', ')}).`);
  }
  for (const [scenario, formulaRows] of [['RUN07', catalog.formulas.slice(0, 2)], ['RUN06', catalog.formulas.slice(2, 3)],
    ['RUN17', catalog.formulas.slice(3, 4)]]) {
    const materialPrefix = `MP-TEST-ONLY-${scenario}-`;
    for (const formula of formulaRows) {
      if (!formula.code.includes(`TESTONLY-${scenario}`) || !formula.ingredients.length || formula.ingredients.some((ingredient) => !ingredient.internal_code.startsWith(materialPrefix)) ||
          formula.ingredients.reduce((sum, ingredient) => sum + ingredient.quantity, 0) !== formula.batch_size_kg) {
        fail('RUN06_V3_SCENARIO_ISOLATION_INVALID', `Each formula must use only its own run-scoped materials and balance at ${scenario}.`);
      }
    }
  }
  if (catalog.formulas.length !== 4 || catalog.run06.formula.allowedExtruderMachineNumbers.join(',') !== '2,4' || catalog.run06.formula.batch_size_kg !== 500 ||
      catalog.run06.pti.color !== 'AZUL' || catalog.run06.outputColor !== 'AZUL' ||
      catalog.run07.source.formula.allowedExtruderMachineNumbers.join(',') !== '2' || catalog.run07.target.formula.allowedExtruderMachineNumbers.join(',') !== '2' ||
      catalog.run07.source.formula.batch_size_kg !== 250 || catalog.run07.target.formula.batch_size_kg !== 250 ||
      catalog.run07.source.pti.color !== 'AZUL' || catalog.run07.target.pti.color !== 'VERDE' ||
      catalog.run07.source.containerCount !== 1 || catalog.run07.target.containerCount !== 1 ||
      catalog.run17.formula.allowedExtruderMachineNumbers.join(',') !== '2' ||
      catalog.run17.scannedPti.formulaCode !== catalog.run17.formula.code || catalog.run17.scannedPti.formulaIdKey !== 'run17Scanned' ||
      catalog.run17.compatiblePti.formulaCode !== null || catalog.run17.compatiblePti.formulaIdKey !== null) {
    fail('RUN06_V3_FORMULA_PTI_INCOHERENT', 'Run 06/07 synthetic formulas, colors, machine bounds, batch quantities, or queue counts differ from the existing scenario contract.');
  }
  const run17 = catalog.run17;
  const run20 = catalog.run20;
  const parentToken = getRun06V2References(parentDocument).executionKey.replace(/-/g, '').slice(0, 12);
  if (run17?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !run17.scannedPti.code.startsWith(`${run17.fixtureNamespace}:`) ||
      run17.scannedPti.code !== run17.scenarioValues.scannedPti.code || run17.compatiblePti.code !== run17.scenarioValues.compatiblePti.code ||
      run17.scannedPti.code === run17.compatiblePti.code || run17.bom.code !== run17.scenarioValues.bom.code ||
      run17.bom.default_route.join(',') !== 'TELARES,LAMINADO' || run17.bom.allowed_routes[0].join(',') !== 'TELARES,LAMINADO' ||
      run17.bomItem.ptiCode !== run17.compatiblePti.code || run17.bomItem.ptiCode === run17.scannedPti.code ||
      run17.loom.supportedPtiCodes.length !== 2 || !run17.loom.supportedPtiCodes.includes(run17.scannedPti.code) ||
      run17.loom.supportedBomCode !== run17.bom.code ||
      run20?.status !== 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX' || run20.scenarioValues?.testOnly !== true ||
      Object.hasOwn(run20, 'specification') || Object.hasOwn(run20, 'sourceFormula') ||
      canonicalJson(catalog.expectedInsertCounts) !== canonicalJson({ material_codes: 18, materials: 18,
        formulas: 4, formula_ingredients: 24, extrusoras_formulas: 5, pti_products: 5, production_boms: 1,
        production_bom_items: 1, looms: 1 })) {
    fail('V3_CATALOG_SCENARIO_FIXTURES_INVALID', 'RUN-17/RUN-20 TEST_ONLY catalog rows and mass/routes must exactly reconcile with their versioned scenario plans.');
  }
  return expected;
}

function hashTableProjection(row, columns) {
  const projection = {};
  for (const column of columns) {
    const value = row[column];
    projection[column] = value instanceof Date ? value.toISOString() : value;
  }
  return HASH(Buffer.from(JSON.stringify(projection), 'utf8'));
}

function assertCompleteSnapshot(snapshot, label, expectedVersion) {
  if (!snapshot || ![2, 3].includes(snapshot.fingerprintVersion) ||
      (expectedVersion != null && snapshot.fingerprintVersion !== expectedVersion) ||
      snapshot.masterTablesEvaluated !== MASTER_DATA_TABLES.length || snapshot.tables?.length !== MASTER_DATA_TABLES.length ||
      !Number.isSafeInteger(snapshot.totalMasterRows) || !HASH_PATTERN.test(String(snapshot.globalMasterDataSha256 || ''))) {
    fail('RUN06_V3_SNAPSHOT_INVALID', `${label} must be a complete protected master-data fingerprint.`);
  }
  for (const [index, contract] of MASTER_DATA_TABLES.entries()) {
    const table = snapshot.tables[index];
    if (!table || table.table !== contract.table || !Number.isSafeInteger(table.rowCount) || table.rowCount < 0 ||
        !HASH_PATTERN.test(String(table.sha256 || '')) || !Array.isArray(table.rowHashes) || table.rowHashes.length !== table.rowCount ||
        table.rowHashes.some((hash) => !HASH_PATTERN.test(String(hash)))) {
      fail('RUN06_V3_SNAPSHOT_INVALID', `${label} row hashes differ from the protected table contract at ${contract.table}.`);
    }
  }
  if (snapshot.tables.reduce((sum, table) => sum + table.rowCount, 0) !== snapshot.totalMasterRows) {
    fail('RUN06_V3_SNAPSHOT_INVALID', `${label} total row count differs from table snapshots.`);
  }
  return true;
}

function subtractMultiset(after, before, label) {
  const counts = new Map();
  for (const value of after || []) counts.set(value, (counts.get(value) || 0) + 1);
  for (const value of before || []) {
    const count = counts.get(value) || 0;
    if (count < 1) fail('RUN06_V3_PROTECTED_ROW_REMOVED', `A sealed prior row disappeared from ${label}.`);
    if (count === 1) counts.delete(value); else counts.set(value, count - 1);
  }
  return [...counts.entries()].flatMap(([value, count]) => Array(count).fill(value)).sort();
}

function assertSnapshotDeltas(before, after, insertedRows) {
  assertCompleteSnapshot(before?.operationalV3, 'before operational fingerprint', 3);
  assertCompleteSnapshot(after?.operationalV3, 'after operational fingerprint', 3);
  assertCompleteSnapshot(before?.historicalV2, 'before historical projection', 2);
  assertCompleteSnapshot(after?.historicalV2, 'after historical projection', 2);
  const insertedHashes = new Map();
  const deltas = {};
  for (const { table } of MASTER_DATA_TABLES) {
    const contract = MASTER_DATA_TABLES.find((item) => item.table === table);
    const historicalColumns = before.historicalV2.tables.find((item) => item.table === table)?.protectedColumns;
    const operationalColumns = contract?.immutableCols || contract?.protectedColumns;
    if (!Array.isArray(historicalColumns) || !historicalColumns.length || !Array.isArray(operationalColumns) || !operationalColumns.length) {
      fail('RUN06_V3_FINGERPRINT_COLUMNS_INVALID', `Historical or operational columns are missing at ${table}.`);
    }
    const rows = insertedRows.get(table) || [];
    const historical = rows.map((row) => hashTableProjection(row, historicalColumns)).sort();
    const operational = rows.map((row) => hashTableProjection(row, operationalColumns)).sort();
    insertedHashes.set(table, { count: rows.length, historicalV2: historical, operationalV3: operational });
    const beforeHistorical = before.historicalRows.get(table);
    const afterHistorical = after.historicalRows.get(table);
    const beforeOperational = before.operationalRows.get(table);
    const afterOperational = after.operationalRows.get(table);
    if (!Array.isArray(beforeHistorical) || !Array.isArray(afterHistorical) || !Array.isArray(beforeOperational) || !Array.isArray(afterOperational)) {
      fail('RUN06_V3_ROW_HASHES_MISSING', `Full protected row hashes are required at ${table}.`);
    }
    const historicalAdded = subtractMultiset(afterHistorical, beforeHistorical, `historical.${table}`);
    const operationalAdded = subtractMultiset(afterOperational, beforeOperational, `operational.${table}`);
    const expectedHistorical = rows.length ? historical : [];
    const expectedOperational = rows.length ? operational : [];
    if (canonicalJson(historicalAdded) !== canonicalJson(expectedHistorical) || canonicalJson(operationalAdded) !== canonicalJson(expectedOperational)) {
      fail('RUN06_V3_UNAUTHORIZED_TABLE_DELTA', `Observed protected row additions differ from the exact insert allowlist at ${table}.`);
    }
    deltas[table] = rows.length;
    const hb = before.historicalV2.tables.find((row) => row.table === table);
    const ha = after.historicalV2.tables.find((row) => row.table === table);
    const ob = before.operationalV3.tables.find((row) => row.table === table);
    const oa = after.operationalV3.tables.find((row) => row.table === table);
    const expectedDelta = EXPECTED_TABLE_DELTAS[table] || 0;
    if (rows.length !== expectedDelta || ha.rowCount !== hb.rowCount + expectedDelta || oa.rowCount !== ob.rowCount + expectedDelta ||
        (expectedDelta === 0 && (ha.sha256 !== hb.sha256 || oa.sha256 !== ob.sha256))) {
      fail('RUN06_V3_UNAUTHORIZED_TABLE_DELTA', `Only the exact v3 fixture rows may be added; ${table} changed outside its contract.`);
    }
  }
  if (canonicalJson(deltas) !== canonicalJson(EXPECTED_TABLE_DELTAS)) {
    fail('RUN06_V3_UNAUTHORIZED_TABLE_DELTA', 'The v3 fixture must insert exactly 77 RUN06/07/17 catalog rows in its sealed table allowlist.');
  }
  return { tableDeltas: deltas, insertedHashes };
}

function assertParentAndTarget(parentArtifact, parentBytes, extension, expectedInstanceId) {
  const parent = parentArtifact?.document || parentArtifact;
  if (!parent || parentArtifact?.chainVersion !== 2 || !Buffer.isBuffer(parentBytes) ||
      HASH(parentBytes) !== extension?.parentSeal?.fileSha256 || HASH(parentBytes) !== extension?.parentSeal?.embeddedBytesSha256 ||
      parentBytes.toString('base64') !== extension?.parentSeal?.rawFileBase64 || extension.parentSeal.fileName !== v2.EXTENSION_FILE_NAME ||
      canonicalJson(JSON.parse(parentBytes.toString('utf8'))) !== canonicalJson(parent) ||
      extension.parentSeal.payloadSha256 !== parent?.artifactSeal?.payloadSha256) {
    fail('RUN06_V3_PARENT_SEAL_INVALID', 'RUN-06 v3 must preserve the exact byte-for-byte v2 parent.');
  }
  if (extension.target?.database !== admin.TARGET.database || extension.target?.host !== admin.TARGET.host ||
      Number(extension.target?.port) !== admin.TARGET.port || extension.target?.marker !== admin.TARGET.marker ||
      extension.target?.runtime !== admin.TARGET.runtime || extension.target?.migrator !== admin.TARGET.migrator ||
      !UUID_PATTERN.test(String(expectedInstanceId || '')) || extension.target?.instanceId !== expectedInstanceId ||
      parent.target?.instanceId !== expectedInstanceId || canonicalJson(extension.priorOperatingSeal) !== canonicalJson(parent.priorOperatingSeal)) {
    fail('RUN06_V3_TARGET_MISMATCH', 'RUN-06 v3 target or instance differs from the sealed v2 industrial QA target.');
  }
  return parent;
}

function assertV3ExtensionChain({ parentArtifact, parentBytes, extension, expectedInstanceId } = {}) {
  if (!extension || extension.format !== EXTENSION_FORMAT || extension.contractVersion !== CONTRACT_VERSION ||
      extension.status !== 'SEALED' || !verifyExtensionSeal(extension)) {
    fail('RUN06_V3_SEAL_INVALID', 'RUN-06 v3 extension format, version, status, or seal is invalid.');
  }
  const parent = assertParentAndTarget(parentArtifact, parentBytes, extension, expectedInstanceId);
  const evidence = extension.extensionEvidence;
  const catalog = assertRun06FixtureCatalog(evidence?.fixtureCatalog, parent);
  const deltaNames = Object.keys(EXPECTED_TABLE_DELTAS).filter((table) => EXPECTED_TABLE_DELTAS[table] > 0).sort();
  if (evidence?.transaction?.isolation !== 'SERIALIZABLE' || evidence.transaction.committed !== true ||
      evidence.transaction.insertOnly !== true || evidence.transaction.usedUpdate !== false ||
      evidence.transaction.usedDelete !== false || evidence.transaction.usedTruncate !== false ||
      evidence.transaction.target !== admin.TARGET.database || evidence.transaction.role !== admin.TARGET.migrator ||
      evidence.guards?.before !== 60 || evidence.guards?.after !== 60 ||
      canonicalJson(evidence.insertedTables) !== canonicalJson(deltaNames) ||
      canonicalJson(evidence.tableDeltas) !== canonicalJson(EXPECTED_TABLE_DELTAS)) {
    fail('RUN06_V3_EVIDENCE_INVALID', 'V3 must be a committed serializable insert-only extension with 60 guards preserved.');
  }
  if (canonicalJson(evidence.parentFinalFingerprint) !== canonicalJson(parent.finalOperatingFingerprint) ||
      canonicalJson(evidence.historicalV2?.before) !== canonicalJson(parent.extensionEvidence.historicalV2.after) ||
      canonicalJson(evidence.operationalV3?.before) !== canonicalJson(parent.finalOperatingFingerprint) ||
      canonicalJson(extension.finalOperatingFingerprint) !== canonicalJson(evidence.operationalV3?.after)) {
    fail('RUN06_V3_FINGERPRINT_CHAIN_INVALID', 'RUN-06 v3 fingerprints do not append to the exact sealed v2 candidate.');
  }
  assertCompleteSnapshot(evidence.operationalV3.before, 'v3 operational before', 3);
  assertCompleteSnapshot(evidence.operationalV3.after, 'v3 operational after', 3);
  assertCompleteSnapshot(evidence.historicalV2.before, 'v3 historical before', 2);
  assertCompleteSnapshot(evidence.historicalV2.after, 'v3 historical after', 2);
  const transitions = evidence.rowTransitions;
  if (!Array.isArray(transitions) || transitions.length !== MASTER_DATA_TABLES.length || !evidence.insertedRows || typeof evidence.insertedRows !== 'object') {
    fail('RUN06_V3_ROW_TRANSITION_INVALID', 'RUN-06 v3 requires before/after protected row hashes for all 30 tables.');
  }
  for (const [index, { table }] of MASTER_DATA_TABLES.entries()) {
    const row = transitions[index];
    const inserted = evidence.insertedRows[table];
    const hb = evidence.historicalV2.before.tables[index];
    const ha = evidence.historicalV2.after.tables[index];
    const ob = evidence.operationalV3.before.tables[index];
    const oa = evidence.operationalV3.after.tables[index];
    const delta = EXPECTED_TABLE_DELTAS[table] || 0;
    if (!row || row.table !== table || !inserted || inserted.insertedCount !== delta ||
        hb.rowCount + delta !== ha.rowCount || ob.rowCount + delta !== oa.rowCount ||
        canonicalJson(row.historicalV2BeforeRowHashes) !== canonicalJson(hb.rowHashes) ||
        canonicalJson(row.historicalV2AfterRowHashes) !== canonicalJson(ha.rowHashes) ||
        canonicalJson(row.operationalV3BeforeRowHashes) !== canonicalJson(ob.rowHashes) ||
        canonicalJson(row.operationalV3AfterRowHashes) !== canonicalJson(oa.rowHashes)) {
      fail('RUN06_V3_ROW_TRANSITION_INVALID', `RUN-06 v3 row-hash transition differs at ${table}.`);
    }
    const historicalAdded = subtractMultiset(ha.rowHashes, hb.rowHashes, `sealed historical.${table}`);
    const operationalAdded = subtractMultiset(oa.rowHashes, ob.rowHashes, `sealed operational.${table}`);
    const expectedHistorical = [...(inserted.historicalV2RowHashes || [])].sort();
    const expectedOperational = [...(inserted.operationalV3RowHashes || [])].sort();
    if (historicalAdded.length !== delta || operationalAdded.length !== delta ||
        canonicalJson(historicalAdded) !== canonicalJson(expectedHistorical) || canonicalJson(operationalAdded) !== canonicalJson(expectedOperational) ||
        canonicalJson(row.historicalV2InsertedRowHashes) !== canonicalJson(expectedHistorical) ||
        canonicalJson(row.operationalV3InsertedRowHashes) !== canonicalJson(expectedOperational) ||
        (delta === 0 && (hb.sha256 !== ha.sha256 || ob.sha256 !== oa.sha256))) {
      fail('RUN06_V3_UNAUTHORIZED_TABLE_DELTA', `V3 changed protected records outside its exact TEST_ONLY insert count at ${table}.`);
    }
  }
  const ids = evidence.insertedRecordIds || {};
  const records = evidence.insertedRecords || {};
  const idArray = (name, length) => Array.isArray(ids[name]) && ids[name].length === length &&
    ids[name].every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0) &&
    new Set(ids[name].map(Number)).size === length;
  const formulas = records.formulas;
  const ptis = records.ptiProducts;
  const materials = records.materials;
  const materialCodes = records.materialCodes;
  const ingredients = records.ingredients;
  const matrices = records.matrices;
  const productionBoms = records.productionBoms;
  const productionBomItems = records.productionBomItems;
  const looms = records.looms;
  if (evidence.fixtureOnly !== true ||
      !idArray('materialCodeIds', 18) || !idArray('materialIds', 18) || !idArray('formulaIds', 4) ||
      !idArray('ingredientIds', 24) || !idArray('extruderFormulaIds', 5) || !idArray('ptiProductIds', 5) ||
      !idArray('productionBomIds', 1) || !idArray('productionBomItemIds', 1) || !idArray('loomIds', 1) ||
      !Array.isArray(materialCodes) || materialCodes.length !== 18 || !Array.isArray(materials) || materials.length !== 18 ||
      !Array.isArray(formulas) || formulas.length !== 4 || !Array.isArray(ingredients) || ingredients.length !== 24 ||
      !Array.isArray(matrices) || matrices.length !== 5 || !Array.isArray(ptis) || ptis.length !== 5 ||
      !Array.isArray(productionBoms) || productionBoms.length !== 1 || !Array.isArray(productionBomItems) || productionBomItems.length !== 1 ||
      !Array.isArray(looms) || looms.length !== 1) {
    fail('RUN06_V3_INSERTED_RECORDS_INVALID', 'V3 inserted-row identities must cover exactly 77 authorized RUN06/07/17 TEST_ONLY rows.');
  }
  const materialIdsByCode = new Map(catalog.materials.map((row, index) => [row.internal_code, Number(ids.materialIds[index])]));
  if (materialCodes.some((row, index) => Number(row.id) !== Number(ids.materialCodeIds[index]) || row.code !== catalog.materials[index].materialCode) ||
      materials.some((row, index) => Number(row.id) !== Number(ids.materialIds[index]) || row.internal_code !== catalog.materials[index].internal_code ||
        Number(row.material_code_id) !== Number(ids.materialCodeIds[index]) || row.is_active !== true) ||
      formulas.some((row, index) => Number(row.id) !== Number(ids.formulaIds[index]) || row.code !== catalog.formulas[index].code || row.is_active !== true) ||
      ptis.some((row, index) => Number(row.id) !== Number(ids.ptiProductIds[index]) || row.code !== catalog.ptiProducts[index].code ||
        (catalog.ptiProducts[index].formulaIdKey == null ? row.formula_id != null :
          Number(row.formula_id) !== Number(ids.formulaIds[catalog.formulas.findIndex((formula) => formula.formulaIdKey === catalog.ptiProducts[index].formulaIdKey)])) ||
        row.color !== catalog.ptiProducts[index].color || row.is_active !== true) ||
      ingredients.some((row, index) => {
        const spec = catalog.ingredients[index];
        const formulaIndex = catalog.formulas.findIndex((formula) => formula.formulaIdKey === spec.formulaKey);
        return Number(row.id) !== Number(ids.ingredientIds[index]) || Number(row.formula_id) !== Number(ids.formulaIds[formulaIndex]) ||
          Number(row.material_id) !== materialIdsByCode.get(spec.internal_code) || Number(row.quantity) !== Number(spec.quantity) || row.unit !== 'KG';
      }) ||
      matrices.some((row, index) => {
        const expectedPairs = catalog.formulas.flatMap((formula, formulaIndex) => formula.allowedExtruderMachineNumbers.map((machineNumber) => ({
          formulaId: Number(ids.formulaIds[formulaIndex]),
          extruderId: Number(machineNumber === 2 ? catalog.run06.sourceExtruderId : catalog.run06.destinationExtruderId),
        })));
        const pair = expectedPairs[index];
        return Number(row.id) !== Number(ids.extruderFormulaIds[index]) || row.is_allowed !== true || !pair ||
          Number(row.formula_id) !== pair.formulaId || Number(row.extruder_id) !== pair.extruderId;
      })) {
    fail('RUN06_V3_INSERTED_RECORDS_INVALID', 'V3 inserted readback rows do not match the sealed formulas, independent materials, PTIs, or fixed machine allowlists.');
  }
  const run17BomId = Number(ids.productionBomIds[0]);
  const run17ScannedPtiId = Number(ids.ptiProductIds[3]);
  const run17CompatiblePtiId = Number(ids.ptiProductIds[4]);
  const parseArray = (value) => Array.isArray(value) ? value.map(Number) : typeof value === 'string' ? (() => { try { return JSON.parse(value).map(Number); } catch { return []; } })() : [];
  if (Number(productionBoms[0].id) !== run17BomId || productionBoms[0].code !== catalog.run17.bom.code ||
      productionBoms[0].is_active !== true || productionBoms[0].is_provisional === true ||
      Number(productionBomItems[0].id) !== Number(ids.productionBomItemIds[0]) || Number(productionBomItems[0].bom_id) !== run17BomId ||
      Number(productionBomItems[0].pti_product_id) !== run17CompatiblePtiId || Number(productionBomItems[0].pti_product_id) === run17ScannedPtiId ||
      Number(looms[0].id) !== Number(ids.loomIds[0]) || looms[0].code !== catalog.run17.loom.code ||
      Number(looms[0].current_bom_id) !== run17BomId || !parseArray(looms[0].supported_pti_types).includes(run17ScannedPtiId) ||
      !parseArray(looms[0].supported_pti_types).includes(run17CompatiblePtiId) || !parseArray(looms[0].supported_bom_ids).includes(run17BomId)) {
    fail('V3_RUN17_INSERTED_RECORDS_INVALID', 'RUN-17 BOM excludes the scanned PTI and includes only its compatible PTI.');
  }
  const scenarios = evidence.scenarios || {};
  const run06 = scenarios.run06 || {};
  const run07 = scenarios.run07 || {};
  if (run06.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || run06.fixtureNamespace !== catalog.fixtureNamespace ||
      Number(run06.formulaId) !== Number(ids.formulaIds[2]) || run06.formulaCode !== catalog.run06.formula.code ||
      Number(run06.ptiProductId) !== Number(ids.ptiProductIds[2]) || run06.ptiCode !== catalog.run06.pti.code ||
      canonicalJson(run06.materialIds) !== canonicalJson(ids.materialIds.slice(0, 6)) ||
      run07.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || run07.fixtureNamespace !== catalog.fixtureNamespace ||
      run07.executionKey !== catalog.executionKey || run07.executionKey !== catalog.run07.executionKey ||
      canonicalJson(run07.syntheticMeasurementContract) !== canonicalJson(catalog.run07.syntheticMeasurementContract) ||
      run07.queueingPrerequisites?.sourceContainerCount !== 1 || run07.queueingPrerequisites?.targetContainerCount !== 1 ||
      canonicalJson(run07.source?.materialIds) !== canonicalJson(ids.materialIds.slice(6, 12)) ||
      canonicalJson(run07.target?.materialIds) !== canonicalJson(ids.materialIds.slice(6, 12)) ||
      Number(run07.source?.formulaId) !== Number(ids.formulaIds[0]) || run07.source?.formulaCode !== catalog.run07.source.formula.code ||
      Number(run07.source?.ptiProductId) !== Number(ids.ptiProductIds[0]) || run07.source?.ptiCode !== catalog.run07.source.pti.code ||
      Number(run07.target?.formulaId) !== Number(ids.formulaIds[1]) || run07.target?.formulaCode !== catalog.run07.target.formula.code ||
      Number(run07.target?.ptiProductId) !== Number(ids.ptiProductIds[1]) || run07.target?.ptiCode !== catalog.run07.target.pti.code ||
      canonicalJson(run07.references) !== canonicalJson({ sourceFormulaId: Number(ids.formulaIds[0]), targetFormulaId: Number(ids.formulaIds[1]),
        sourcePtiProductId: Number(ids.ptiProductIds[0]), targetPtiProductId: Number(ids.ptiProductIds[1]), materialIds: ids.materialIds.slice(6, 12).map(Number) })) {
    fail('RUN06_V3_SCENARIO_EVIDENCE_INVALID', 'RUN-06/07 sealed scenario references must identify their exact independent fixtures and TEST_ONLY changeover measurements.');
  }
  const run17 = scenarios.run17 || {};
  const run20 = scenarios.run20 || {};
  if (run17.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || run17.fixtureId !== catalog.run17.fixtureId ||
      run17.fixtureNamespace !== catalog.run17.fixtureNamespace ||
      Number(run17.scannedPtiProductId) !== Number(ids.ptiProductIds[3]) ||
      Number(run17.compatiblePtiProductId) !== Number(ids.ptiProductIds[4]) ||
      Number(run17.formulaId) !== Number(ids.formulaIds[3]) || run17.formulaCode !== catalog.run17.formula.code ||
      canonicalJson(run17.materialIds) !== canonicalJson(ids.materialIds.slice(12, 18)) ||
      Number(run17.bomId) !== run17BomId || Number(run17.bomItemId) !== Number(ids.productionBomItemIds[0]) ||
      Number(run17.loomId) !== Number(ids.loomIds[0]) || run17.scannedPtiCode !== catalog.run17.scannedPti.code ||
      run17.compatiblePtiCode !== catalog.run17.compatiblePti.code || run17.bomCode !== catalog.run17.bom.code ||
      run17.loomCode !== catalog.run17.loom.code || canonicalJson(run17.syntheticContract) !== canonicalJson(catalog.run17.scenarioValues) ||
      run20.status !== 'DEFERRED_SINGLE_ACTIVE_SPEC_INDEX' || run20.fixtureId !== catalog.run20.fixtureId ||
      run20.fixtureNamespace !== catalog.run20.fixtureNamespace || Object.hasOwn(run20, 'specificationId') ||
      canonicalJson(run20.syntheticContract) !== canonicalJson(catalog.run20.scenarioValues)) {
    fail('V3_RUN17_RUN20_SCENARIO_EVIDENCE_INVALID', 'RUN-17 must bind its readback IDs and compatible PTIs; RUN-20 must remain explicitly deferred without seeded IDs.');
  }
  return true;
}

function getV3ArtifactPath(localDataDir) {
  if (!localDataDir) fail('V3_PROTECTED_DIRECTORY_REQUIRED', 'LOCALAPPDATA is required for the v3 seal.');
  return path.join(v2.getProtectedDirectory(localDataDir), EXTENSION_FILE_NAME);
}

function getRun06V3ArtifactPath(localDataDir) { return getV3ArtifactPath(localDataDir); }

function readRegularV3Artifact(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('V3_EXTENSION_ARTIFACT_INVALID', 'Protected v3 extension must be a regular, non-symlink file.');
  const bytes = fs.readFileSync(file);
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch { fail('V3_EXTENSION_ARTIFACT_INVALID', 'Protected v3 extension is not valid JSON.'); }
  return { file, bytes, document, fileSha256: HASH(bytes) };
}

function readAndVerifyExtensionChainV3({ localDataDir, expectedInstanceId } = {}) {
  const file = readRegularV3Artifact(getV3ArtifactPath(localDataDir));
  const parentArtifact = v2.readAndVerifyExtensionChain({ localDataDir, expectedInstanceId });
  if (!file) return parentArtifact;
  if (!parentArtifact || parentArtifact.chainVersion !== 2) {
    fail('V3_PARENT_REQUIRED', 'A present v3 seal requires its exact verified v2 parent chain.');
  }
  const parentBytes = fs.readFileSync(parentArtifact.file);
  if (HASH(parentBytes) !== parentArtifact.fileSha256) fail('V3_PARENT_SEAL_RACE', 'Sealed v2 parent changed while loading v3.');
  const document = file.fileSha256 === LEGACY_V3_FILE_SHA256 ? restorePinnedLegacyV3Document(file.bytes) : file.document;
  assertV3ExtensionChain({ parentArtifact, parentBytes, extension: document, expectedInstanceId: expectedInstanceId || parentArtifact.document.target.instanceId });
  return { document, file: file.file, fileSha256: file.fileSha256, version: 3, chainVersion: 3,
    parent: parentArtifact, finalOperatingFingerprint: document.finalOperatingFingerprint };
}

function assertLiveFingerprintMatchesExtensionV3(liveFingerprint, artifact) {
  const document = artifact?.document || artifact;
  const expected = document?.finalOperatingFingerprint;
  if (!expected) fail('V3_FINAL_FINGERPRINT_MISSING', 'Verified v3 extension chain has no final operational fingerprint.');
  const differences = admin.compareFingerprint(liveFingerprint, expected);
  if (differences.length) fail('V3_FINGERPRINT_MISMATCH', `Live operational fingerprint differs from the sealed v3 chain: ${differences.join('; ')}.`);
  return true;
}

module.exports = {
  CONTRACT_VERSION, EXTENSION_FORMAT, EXTENSION_FILE_NAME, INSERT_TABLE_ALLOWLIST, EXPECTED_TABLE_DELTAS,
  canonicalJson, payloadSha256, sealExtension, verifyExtensionSeal, restorePinnedLegacyV3Document, normalizeExecutionKey, getRun06V2References,
  buildRun06FixtureCatalog, assertRun06FixtureCatalog, hashTableProjection, assertCompleteSnapshot, subtractMultiset,
  assertSnapshotDeltas, assertV3ExtensionChain, assertRun06V3Extension: assertV3ExtensionChain,
  getV3ArtifactPath, getRun06V3ArtifactPath, readAndVerifyExtensionChainV3, assertLiveFingerprintMatchesExtensionV3,
};
