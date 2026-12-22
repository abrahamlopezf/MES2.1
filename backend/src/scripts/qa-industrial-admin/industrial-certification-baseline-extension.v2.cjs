'use strict';

// Append-only v2 contract for the protected industrial QA extension chain.
// This module separates read/verification from the optional seeder: importing
// it never loads credentials and never connects to PostgreSQL.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const v1 = require('./industrial-certification-baseline-extension.v1.cjs');
const transition = require('./verify-fingerprint-transition');
const admin = require('./apply-admin');
const { MASTER_DATA_TABLES, HISTORICAL_BASELINE_REFERENCE } = require('../master-data-fingerprint');

const CONTRACT_VERSION = 2;
const EXTENSION_FORMAT = 'traceflow-qa-industrial-operating-master-data-baseline-extension-chain';
const EXTENSION_FILE_NAME = 'master-data-baseline-v3-operational-extension-v2.json';
const EXTENSION_NAMESPACE_PREFIX = 'TFQA-CERT-EXT-V2';
const V2_INSERT_ALLOWLIST = Object.freeze([
  'material_codes', 'materials', 'formulas', 'formula_ingredients', 'pti_products', 'extrusoras_formulas',
  'production_boms', 'production_bom_items',
]);
const EXPECTED_DELTA = Object.freeze({
  material_codes: 6,
  materials: 6,
  formulas: 3,
  formula_ingredients: 18,
  pti_products: 2,
  extrusoras_formulas: 4,
  production_boms: 1,
  production_bom_items: 1,
});
const HASH_PATTERN = /^[a-f0-9]{64}$/i;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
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
  const payload = { ...document };
  delete payload.artifactSeal;
  return { ...payload, artifactSeal: { algorithm: 'sha256', payloadSha256: payloadSha256(payload) } };
}

function verifyExtensionSeal(document) {
  return document?.artifactSeal?.algorithm === 'sha256' &&
    HASH_PATTERN.test(String(document.artifactSeal.payloadSha256 || '')) &&
    document.artifactSeal.payloadSha256 === payloadSha256(document);
}

function normalizeExecutionKey(value) {
  const key = String(value || '').trim().toUpperCase();
  if (!UUID_PATTERN.test(key)) fail('EXECUTION_KEY_INVALID', 'A fresh UUID execution key is required for the v2 TEST_ONLY fixture.');
  return key;
}

function buildFixtureCatalog(executionKey) {
  const key = normalizeExecutionKey(executionKey);
  const token = key.replace(/-/g, '').slice(0, 12);
  const namespace = `${EXTENSION_NAMESPACE_PREFIX}-${key}`;
  const rawMaterialNames = ['Resina base A', 'Resina base B', 'Concentrado azul', 'Concentrado negro', 'Aditivo de proceso', 'Estabilizante'];
  const materials = rawMaterialNames.map((label, index) => {
    const suffix = String(index + 1).padStart(3, '0');
    const code = `MP-TEST-ONLY-${token}-${suffix}`;
    return Object.freeze({
      index: index + 1,
      code,
      materialCode: `TESTONLY-MP-${token}-${suffix}`,
      internal_code: code,
      internal_consecutive: suffix,
      name: `TEST_ONLY ${label} ${suffix}`,
      description: `${namespace}; raw material measurement fixture only; no client catalog equivalence.`,
      quantityUnit: 'KG',
      traceability_level: 'LOT',
      status: 'ACTIVE',
      is_active: true,
    });
  });
  const formulaSpecs = [
    { suffix: 'A', code: `F-EXT-CUSTOM-TESTONLY-RUN07A-${token}`, name: `TEST_ONLY RUN-07 mezcla inicial ${token}`, quantities: [250, 75, 60, 50, 40, 25], allowedExtruderMachineNumbers: [2] },
    { suffix: 'B', code: `F-EXT-CUSTOM-TESTONLY-RUN07B-${token}`, name: `TEST_ONLY RUN-07 mezcla destino ${token}`, quantities: [200, 100, 75, 50, 50, 25], allowedExtruderMachineNumbers: [2] },
    { suffix: 'C', code: `F-EXT-CUSTOM-TESTONLY-RUN06C-${token}`, name: `TEST_ONLY RUN-06 traslado ${token}`, quantities: [220, 80, 60, 50, 45, 45], allowedExtruderMachineNumbers: [2, 4] },
  ].map((formula) => Object.freeze({
    ...formula,
    total_kg: formula.quantities.reduce((sum, quantity) => sum + quantity, 0),
    ingredients: Object.freeze(formula.quantities.map((quantity, index) => Object.freeze({
      materialIndex: index + 1,
      internal_code: materials[index].internal_code,
      quantity,
      percentage: Number((quantity / 5).toFixed(4)),
      unit: 'KG',
    }))),
    description: `${namespace}; TEST_ONLY synthetic ${formula.suffix === 'C' ? 'RUN-06 transfer' : 'RUN-07 changeover'} formula, fixed only to the explicitly allowlisted existing extruders. Not a production recipe.`,
    batch_size_kg: 500,
    expected_yield_pieces: 500,
    expected_yield_kg: 500,
    extruder_assignment_mode: 'FIXED',
    extruder_machine_number: formula.allowedExtruderMachineNumbers[0],
    is_active: true,
  }));
  const ptiProducts = formulaSpecs.filter((formula) => formula.suffix !== 'C').map((formula, index) => Object.freeze({
    formulaSuffix: formula.suffix,
    code: `TEST_ONLY_RUN07_V2_PTI_${formula.suffix}_${token}`,
    name: `TEST_ONLY RUN-07 Extrusión ${formula.suffix} ${token}`,
    specifications: `${namespace}; synthetic PTI identity for controlled QA only. Weights are not physical standards.`,
    formulaCode: formula.code,
    extrusion_machine_number: 2,
    telares_subarea_code: 'TR',
    color: `TEST_ONLY_${formula.suffix}`,
    unit_weight_kg: 1,
    empty_spool_weight_kg: 0.1,
    unit_weight_includes_spool_tare: true,
    net_unit_weight_kg: 0.9,
    unit_price: 0,
    is_active: true,
    index: index + 1,
  }));
  const measurements = Object.freeze({
    provenance: 'TEST_ONLY_SYNTHETIC',
    scaleReference: `TEST_ONLY_SCALE_RUN07_PURGE_${token}`,
    measuredAt: '2026-12-14T07:00:00.000Z',
    purgeWeightKg: 1.25,
    purgePercentage: 5,
    purgePercentageDenominatorKg: 250,
    purgePercentageDenominatorSource: 'newMixBalanceKg = targetContainerTraceable.quantity_current ?? targetPreparation.remaining_quantity_kg',
    measuredPurgePersistence: 'extrusion_transitions.purge_weight_kg',
    estimatedTransitionScrapPersistence: 'extrusion_scrap_logs(category=MEZCLA_NUEVA, reason=PURGA_TRANSICION_ESTIMADA)',
    estimatedIncomingMixTransitionScrapKg: 12.5,
    remnantWeightKg: 40,
    activeRemainderKg: 40,
    remainingMixDisposition: 'WIP',
    initialQueueMassBalance: Object.freeze({ inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40 }),
    changeoverBreakdown: Object.freeze({
      measuredExternalPurgeKg: 1.25,
      measuredPurgePersistence: 'extrusion_transitions.purge_weight_kg',
      purgePercentage: 5,
      incomingMixBalanceKg: 250,
      incomingMixBalanceSource: 'targetContainerTraceable.quantity_current ?? targetPreparation.remaining_quantity_kg',
      incomingMixEstimatedScrapKg: 12.5,
      estimatedTransitionScrapPersistence: 'extrusion_scrap_logs(category=MEZCLA_NUEVA, reason=PURGA_TRANSICION_ESTIMADA)',
      activeMixRemnantKg: 40,
      activeMixRemnantDisposition: 'WIP',
    }),
  });
  const run01Measurements = Object.freeze({
    provenance: 'TEST_ONLY_SYNTHETIC',
    physicalEvidence: false,
    outputQuantity: 1,
    outputMeters: 100,
    outputWeightKg: 6.5,
    measurement: Object.freeze({ kind: 'output', unit: 'kg', value: 6.5,
      provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false, reference: `TEST_ONLY_SCALE_RUN01_OUTPUT_${token}` }),
    rackIngress: Object.freeze({
      kind: 'rack-ingress',
      provenance: 'TEST_ONLY_SYNTHETIC',
      physicalEvidence: false,
      quantitySpools: 8,
      ptiUnitWeightGrossKg: 1,
      ptiSpoolTareKg: 0.1,
      ptiNetMaterialWeightKg: 0.9,
      rackTareWeightKg: 1,
      rackGrossWeightKg: 9,
      ptiGrossTotalKg: 8,
      ptiSpoolTareTotalKg: 0.8,
      ptiNetMaterialTotalKg: 7.2,
      grossScaleReference: `TEST_ONLY_SCALE_RUN01_RACK_GROSS_${token}`,
      tareScaleReference: `TEST_ONLY_SCALE_RUN01_RACK_TARE_${token}`,
    }),
    rollClose: Object.freeze({
      kind: 'roll-close',
      provenance: 'TEST_ONLY_SYNTHETIC',
      physicalEvidence: false,
      outputQuantity: 1,
      outputMeters: 100,
      outputWeightKg: 6.5,
      scrapWeightKg: 0,
      remainingWipKg: 0.7,
      scrapDecision: 'NO_SCRAP_TEST_ONLY',
      inputNetKg: 7.2,
      outputScaleReference: `TEST_ONLY_SCALE_RUN01_ROLL_${token}`,
    }),
  });
  const bom = Object.freeze({
    code: `TEST_ONLY_RUN01_ROLLO_BOM_${token}`,
    name: `TEST_ONLY RUN-01 ROLLO BOM ${token}`,
    description: `${namespace}; synthetic ROLLO_TELA BOM bound to the v2 formula A PTI for isolated QA only.`,
    product_kind: 'ROLLO_TELA',
    fabric_type: 'TUBULAR',
    target_width_cm: 50,
    target_weight_g_per_m: 65,
    warp_density: 10,
    weft_density: 10,
    output_product_name: `TEST_ONLY RUN-01 roll ${token}`,
    output_color: 'TEST_ONLY_A',
    expected_output_quantity: 1,
    expected_output_unit: 'ROLLO',
    standard_output_meters: 100,
    default_route: Object.freeze(['TELARES', 'LAMINADO', 'CORTE']),
    allowed_routes: Object.freeze([Object.freeze(['TELARES', 'LAMINADO', 'CORTE'])]),
    is_provisional: false,
    is_active: true,
  });
  const bomItem = Object.freeze({
    role: 'AMBOS',
    ptiFormulaSuffix: 'A',
    ratio_percentage: 100,
    consumption_g_per_m: 65,
    consumption_per_meter: null,
    consumption_per_meter_unit: 'KG',
    required_quantity: null,
    required_unit: 'KG',
    notes: `${namespace}; exactly the formula A TEST_ONLY PTI is the roll input.`,
  });
  const records = Object.freeze({
    materials: Object.freeze(materials),
    formula: formulaSpecs[0],
    formulas: Object.freeze(formulaSpecs),
    pti: ptiProducts[0],
    ptiProducts: Object.freeze(ptiProducts),
    bom,
    bomItem,
  });
  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    fixtureClass: 'TEST_ONLY',
    executionKey: key,
    namespace,
    referenceRequirements: Object.freeze({ unitCode: 'KG', extruderCode: 'EXT-02', extruderMachineNumber: 2,
      run06DestinationExtruderCode: 'EXT-04', run06DestinationExtruderMachineNumber: 4,
      requiredTelaresSubareaCode: 'TR', materialInternalCodePrefix: 'MP-', sourceCatalog: 'v1 TEST_ONLY extension family only' }),
    materials: Object.freeze(materials),
    formulas: Object.freeze(formulaSpecs),
    ptiProducts: Object.freeze(ptiProducts),
    records,
    bom,
    bomItem,
    run07: Object.freeze({
      status: 'FIXTURE_ONLY_NOT_EXECUTED',
      extruderMachineNumber: 2,
      sourceFormulaSuffix: 'A',
      targetFormulaSuffix: 'B',
      syntheticMeasurementContract: measurements,
    }),
    run06: Object.freeze({
      status: 'FIXTURE_ONLY_NOT_EXECUTED',
      sourceExtruderMachineNumber: 2,
      destinationExtruderMachineNumber: 4,
      formulaSuffix: 'C',
      allowedExtruderMachineNumbers: Object.freeze([2, 4]),
      requiresPti: false,
    }),
    run01: Object.freeze({
      status: 'FIXTURE_ONLY_NOT_EXECUTED',
      bomCode: bom.code,
      ptiFormulaSuffix: 'A',
      expectedOutputQuantity: 1,
      syntheticMeasurementContract: run01Measurements,
    }),
    insertAllowlist: V2_INSERT_ALLOWLIST,
    expectedDelta: EXPECTED_DELTA,
  });
}

function assertFixtureCatalog(catalog) {
  if (!catalog || catalog.contractVersion !== CONTRACT_VERSION || catalog.fixtureClass !== 'TEST_ONLY' ||
      !UUID_PATTERN.test(String(catalog.executionKey || '')) ||
      catalog.namespace !== `${EXTENSION_NAMESPACE_PREFIX}-${catalog.executionKey}`) {
    fail('V2_FIXTURE_CATALOG_INVALID', 'V2 fixture catalog is not bound to its versioned TEST_ONLY namespace.');
  }
  const expected = buildFixtureCatalog(catalog.executionKey);
  if (canonicalJson(catalog) !== canonicalJson(expected) ||
      catalog.materials.length !== 6 || catalog.materials.some((material) => !material.internal_code.startsWith('MP-')) ||
      catalog.formulas.some((formula) => formula.total_kg !== 500 || formula.ingredients.reduce((sum, item) => sum + item.quantity, 0) !== 500 ||
        formula.ingredients.reduce((sum, item) => sum + item.percentage, 0) !== 100) ||
      catalog.ptiProducts.some((pti) => Math.abs(pti.unit_weight_kg - pti.empty_spool_weight_kg - pti.net_unit_weight_kg) > 0.0001) ||
      canonicalJson(catalog.records) !== canonicalJson({ materials: catalog.materials, formula: catalog.formulas[0], formulas: catalog.formulas,
        pti: catalog.ptiProducts[0], ptiProducts: catalog.ptiProducts, bom: catalog.bom, bomItem: catalog.bomItem }) ||
      catalog.formulas.some((formula) => formula.ingredients.some((ingredient) =>
        ingredient.internal_code !== catalog.materials[ingredient.materialIndex - 1]?.internal_code)) ||
      catalog.formulas.length !== 3 || catalog.formulas[2]?.suffix !== 'C' ||
      canonicalJson(catalog.formulas[2]?.allowedExtruderMachineNumbers) !== canonicalJson([2, 4]) ||
      catalog.formulas[2]?.ingredients.length !== 6 || catalog.formulas[2]?.total_kg !== 500 ||
      catalog.run06?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || catalog.run06?.formulaSuffix !== 'C' ||
      catalog.run06?.sourceExtruderMachineNumber !== 2 || catalog.run06?.destinationExtruderMachineNumber !== 4 ||
      canonicalJson(catalog.run06?.allowedExtruderMachineNumbers) !== canonicalJson([2, 4]) || catalog.run06?.requiresPti !== false ||
      catalog.bom?.product_kind !== 'ROLLO_TELA' || catalog.bomItem?.ptiFormulaSuffix !== 'A' ||
      catalog.run01?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || catalog.run01?.expectedOutputQuantity !== catalog.bom.expected_output_quantity ||
      catalog.run01?.syntheticMeasurementContract?.physicalEvidence !== false ||
      catalog.run01?.syntheticMeasurementContract?.measurement?.kind !== 'output' ||
      catalog.run01?.syntheticMeasurementContract?.measurement?.unit !== 'kg' ||
      catalog.run01?.syntheticMeasurementContract?.measurement?.value !== catalog.run01.syntheticMeasurementContract.outputWeightKg ||
      catalog.run01.syntheticMeasurementContract.rackIngress?.provenance !== 'TEST_ONLY_SYNTHETIC' ||
      catalog.run01.syntheticMeasurementContract.rackIngress?.physicalEvidence !== false ||
      catalog.run01.syntheticMeasurementContract.rackIngress?.rackGrossWeightKg !== 9 ||
      catalog.run01.syntheticMeasurementContract.rackIngress?.rackTareWeightKg !== 1 ||
      catalog.run01.syntheticMeasurementContract.rackIngress?.ptiNetMaterialTotalKg !== 7.2 ||
      catalog.run01.syntheticMeasurementContract.rollClose?.scrapWeightKg !== 0 ||
      catalog.run01.syntheticMeasurementContract.rollClose?.scrapDecision !== 'NO_SCRAP_TEST_ONLY' ||
      catalog.run07?.syntheticMeasurementContract?.purgePercentageDenominatorSource !==
        'newMixBalanceKg = targetContainerTraceable.quantity_current ?? targetPreparation.remaining_quantity_kg' ||
      catalog.run07.syntheticMeasurementContract.measuredPurgePersistence !== 'extrusion_transitions.purge_weight_kg' ||
      catalog.run07.syntheticMeasurementContract.estimatedTransitionScrapPersistence !==
        'extrusion_scrap_logs(category=MEZCLA_NUEVA, reason=PURGA_TRANSICION_ESTIMADA)' ||
      catalog.run07.syntheticMeasurementContract.purgeWeightKg !== 1.25 ||
      catalog.run07.syntheticMeasurementContract.purgePercentage !== 5 ||
      catalog.run07.syntheticMeasurementContract.purgePercentageDenominatorKg !== 250 ||
      catalog.run07.syntheticMeasurementContract.estimatedIncomingMixTransitionScrapKg !== 12.5 ||
      Math.abs(catalog.run07.syntheticMeasurementContract.estimatedIncomingMixTransitionScrapKg -
        catalog.run07.syntheticMeasurementContract.purgePercentageDenominatorKg * catalog.run07.syntheticMeasurementContract.purgePercentage / 100) > 0.001 ||
      canonicalJson(catalog.run07.syntheticMeasurementContract.initialQueueMassBalance) !== canonicalJson({
        inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40,
      }) ||
      canonicalJson(catalog.run07.syntheticMeasurementContract.changeoverBreakdown) !== canonicalJson({
        measuredExternalPurgeKg: 1.25, measuredPurgePersistence: 'extrusion_transitions.purge_weight_kg', purgePercentage: 5,
        incomingMixBalanceKg: 250, incomingMixBalanceSource: 'targetContainerTraceable.quantity_current ?? targetPreparation.remaining_quantity_kg',
        incomingMixEstimatedScrapKg: 12.5,
        estimatedTransitionScrapPersistence: 'extrusion_scrap_logs(category=MEZCLA_NUEVA, reason=PURGA_TRANSICION_ESTIMADA)',
        activeMixRemnantKg: 40, activeMixRemnantDisposition: 'WIP',
      })) {
    fail('V2_FIXTURE_CATALOG_INVALID', 'V2 fixture contract invalid: RUN-07 requires 5% × 250 kg new-mix balance = 12.5 kg estimated MEZCLA_NUEVA scrap; the separately weighed 1.25 kg purge is persisted on extrusion_transitions.purge_weight_kg and is not that percentage result. Formula, PTI, material, or allowlist contract also differs.');
  }
  return expected;
}

function multisetCounts(values) {
  const counts = new Map();
  for (const value of values || []) counts.set(value, (counts.get(value) || 0) + 1);
  return counts;
}

function subtractMultiset(after, before, label) {
  const counts = multisetCounts(after);
  for (const item of before || []) {
    const remaining = counts.get(item) || 0;
    if (remaining <= 0) fail('V2_BASELINE_ROW_REMOVED', `A sealed prior ${label} row is absent in v2.`);
    if (remaining === 1) counts.delete(item);
    else counts.set(item, remaining - 1);
  }
  return [...counts.entries()].flatMap(([value, count]) => Array(count).fill(value)).sort();
}

function assertSnapshot(snapshot, label) {
  if (!snapshot || snapshot.fingerprintVersion !== 2 && snapshot.fingerprintVersion !== 3 ||
      snapshot.masterTablesEvaluated !== MASTER_DATA_TABLES.length || snapshot.tables?.length !== MASTER_DATA_TABLES.length ||
      !Number.isSafeInteger(snapshot.totalMasterRows) || !HASH_PATTERN.test(String(snapshot.globalMasterDataSha256 || ''))) {
    fail('V2_SNAPSHOT_INVALID', `${label} must be a complete sealed 30-table fingerprint snapshot.`);
  }
  for (const [index, contract] of MASTER_DATA_TABLES.entries()) {
    const table = snapshot.tables[index];
    if (!table || table.table !== contract.table || !Number.isSafeInteger(table.rowCount) || table.rowCount < 0 ||
        !HASH_PATTERN.test(String(table.sha256 || '')) || !Array.isArray(table.rowHashes) || table.rowHashes.length !== table.rowCount ||
        table.rowHashes.some((hash) => !HASH_PATTERN.test(String(hash)))) {
      fail('V2_SNAPSHOT_INVALID', `${label} row hashes or order differ from the 30-table contract at ${contract.table}.`);
    }
  }
  if (snapshot.tables.reduce((sum, table) => sum + table.rowCount, 0) !== snapshot.totalMasterRows) {
    fail('V2_SNAPSHOT_INVALID', `${label} total row count differs from its table snapshots.`);
  }
  return true;
}

function assertExactDelta(delta) {
  const actual = Object.fromEntries(Object.entries(delta || {}).filter(([, count]) => Number(count) !== 0).sort(([a], [b]) => a.localeCompare(b)));
  const expected = Object.fromEntries(Object.entries(EXPECTED_DELTA).sort(([a], [b]) => a.localeCompare(b)));
  if (canonicalJson(actual) !== canonicalJson(expected) || Object.keys(delta || {}).some((table) => !MASTER_DATA_TABLES.some((entry) => entry.table === table))) {
    fail('V2_DELTA_NOT_ALLOWLISTED', 'V2 inserted table counts differ from its exact TEST_ONLY allowlist.');
  }
  return true;
}

function assertV2ExtensionChain({ parentArtifact, parentBytes, extension, expectedInstanceId, validateParent = true } = {}) {
  const parent = parentArtifact?.document || parentArtifact;
  if (!parent || !extension || extension.format !== EXTENSION_FORMAT || extension.contractVersion !== CONTRACT_VERSION ||
      extension.status !== 'SEALED' || !verifyExtensionSeal(extension)) {
    fail('V2_EXTENSION_SEAL_INVALID', 'V2 extension format, version, status or write-once SHA-256 seal is invalid.');
  }
  const target = extension.target;
  const expectedTarget = admin.TARGET;
  if (target?.database !== expectedTarget.database || target.host !== expectedTarget.host || Number(target.port) !== expectedTarget.port ||
      target.runtime !== expectedTarget.runtime || target.migrator !== expectedTarget.migrator || target.marker !== expectedTarget.marker ||
      !UUID_PATTERN.test(String(target.instanceId || '')) || (expectedInstanceId && target.instanceId !== expectedInstanceId)) {
    fail('V2_EXTENSION_TARGET_MISMATCH', 'V2 extension target or industrial instance does not match the exact authorized QA identity.');
  }
  const parentSeal = extension.parentSeal;
  const priorBytes = Buffer.from(String(parentSeal?.rawFileBase64 || ''), 'base64');
  if (parentSeal?.fileName !== v1.EXTENSION_FILE_NAME || !Buffer.isBuffer(parentBytes) || !priorBytes.length ||
      HASH(parentBytes) !== parentSeal.fileSha256 || HASH(parentBytes) !== parentSeal.embeddedBytesSha256 ||
      HASH(priorBytes) !== HASH(parentBytes) || priorBytes.toString('base64') !== parentSeal.rawFileBase64 ||
      canonicalJson(JSON.parse(priorBytes.toString('utf8'))) !== canonicalJson(parent) ||
      parentSeal.payloadSha256 !== parent?.artifactSeal?.payloadSha256 ||
      HASH_PATTERN.test(String(parentSeal?.payloadSha256 || '')) !== true) {
    fail('V2_PARENT_SEAL_MISMATCH', 'V2 does not embed the exact byte-for-byte v1 sealed extension as its parent.');
  }
  if (validateParent) v1.assertExtensionSealContract(parent, { validatePriorSeal: true });
  if (canonicalJson(extension.priorOperatingSeal) !== canonicalJson(parent.priorOperatingSeal)) {
    fail('V2_PARENT_OPERATING_SEAL_MISMATCH', 'V2 must point to the exact original operating seal embedded in the byte-preserved v1 parent.');
  }
  if (parent.target?.database !== target.database || parent.target?.host !== target.host || Number(parent.target?.port) !== Number(target.port) ||
      parent.target?.marker !== target.marker || parent.target?.migrator !== target.migrator || parent.target?.instanceId !== target.instanceId) {
    fail('V2_PARENT_TARGET_MISMATCH', 'V2 parent seal is not bound to the same exact target and instance.');
  }

  const evidence = extension.extensionEvidence;
  if (!evidence || evidence.transaction?.isolation !== 'SERIALIZABLE' || evidence.transaction?.committed !== true ||
      evidence.transaction?.insertOnly !== true || evidence.transaction?.usedDelete !== false ||
      evidence.transaction?.usedUpdate !== false || evidence.transaction?.usedTruncate !== false ||
      Number(evidence.guards?.before) !== 60 || Number(evidence.guards?.after) !== 60) {
    fail('V2_EXTENSION_EVIDENCE_INVALID', 'V2 requires one committed SERIALIZABLE insert-only delta and 60 active guards before and after.');
  }
  assertFixtureCatalog(evidence.fixtureCatalog);
  assertExactDelta(evidence.tableDeltas);
  const scope = evidence.catalogScope;
  const ids = scope?.insertedRecordIds;
  const positiveIds = (values, expectedCount) => Array.isArray(values) && values.length === expectedCount &&
    values.every((value) => Number.isSafeInteger(Number(value)) && Number(value) > 0);
  if (!scope || canonicalJson(scope.insertedTables) !== canonicalJson(V2_INSERT_ALLOWLIST) ||
      scope.noClientMaterialReferences !== true || scope.references?.unitCode !== 'KG' ||
      scope.references?.extruderCode !== 'EXT-02' || Number(scope.references?.extruderMachineNumber) !== 2 ||
      scope.references?.run06DestinationExtruderCode !== 'EXT-04' || Number(scope.references?.run06DestinationExtruderMachineNumber) !== 4 ||
      scope.references?.subareaNomenclature !== 'TR' || Number(scope.references?.familyId) <= 0 ||
      Number(scope.references?.unitId) <= 0 || Number(scope.references?.extruderId) <= 0 ||
      !Number.isSafeInteger(Number(scope.references?.run06DestinationExtruderId)) || Number(scope.references.run06DestinationExtruderId) <= 0 ||
      Number(scope.references?.subareaId) <= 0 ||
      !positiveIds(ids?.materialCodeIds, 6) || !positiveIds(ids?.materialIds, 6) ||
      !positiveIds(ids?.formulaIds, 3) || !positiveIds(ids?.ingredientIds, 18) || !positiveIds(ids?.ptiProductIds, 2) ||
      !positiveIds(ids?.extruderFormulaIds, 4) || !Number.isSafeInteger(Number(ids?.bomId)) || Number(ids.bomId) <= 0 ||
      !Number.isSafeInteger(Number(ids?.bomItemId)) || Number(ids.bomItemId) <= 0 ||
      scope.run01?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || Number(scope.run01?.bomId) !== Number(ids.bomId) ||
      Number(scope.run01?.ptiProductId) !== Number(ids.ptiProductIds[0]) || Number(scope.run01?.formulaId) !== Number(ids.formulaIds[0]) ||
      canonicalJson(scope.run01?.measurements) !== canonicalJson(evidence.fixtureCatalog.run01?.syntheticMeasurementContract) ||
      scope.run07?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || Number(scope.run07?.sourceFormulaId) !== Number(ids.formulaIds[0]) ||
      Number(scope.run07?.targetFormulaId) !== Number(ids.formulaIds[1]) ||
      Number(scope.run07?.sourcePtiProductId) !== Number(ids.ptiProductIds[0]) ||
      Number(scope.run07?.targetPtiProductId) !== Number(ids.ptiProductIds[1]) ||
      scope.run06?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' ||
      Number(scope.run06?.sourceExtruderId) !== Number(scope.references.extruderId) ||
      Number(scope.run06?.destinationExtruderId) !== Number(scope.references.run06DestinationExtruderId) ||
      Number(scope.run06?.formulaId) !== Number(ids.formulaIds[2]) ||
      canonicalJson(scope.run06?.allowedExtruderIds) !== canonicalJson([Number(scope.references.extruderId), Number(scope.references.run06DestinationExtruderId)]) ||
      scope.run06?.requiresPti !== false ||
      scope.materialClassifier?.rule !== 'internal_code begins with MP-' || scope.materialClassifier.materials?.length !== 6 ||
      scope.materialClassifier.materials.some((row, index) => row.id !== Number(ids.materialIds[index]) ||
        row.internal_code !== evidence.fixtureCatalog.materials[index]?.internal_code || !row.internal_code.startsWith('MP-') || row.fixtureOnly !== true)) {
    fail('V2_CATALOG_SCOPE_INVALID', 'V2 inserted rows, TEST_ONLY material classifier, run references or insert allowlist differ from the fixture contract.');
  }

  const parentEvidence = parent.extensionEvidence;
  const historicalRoot = parentEvidence?.priorHistoricalBaseline;
  if (!historicalRoot || historicalRoot.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      historicalRoot.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      historicalRoot.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      canonicalJson(evidence.priorHistoricalBaseline) !== canonicalJson(historicalRoot)) {
    fail('V2_HISTORICAL_ROOT_MISMATCH', 'V2 must preserve the original historical baseline and its complete row-hash representation.');
  }
  const priorHistoricalV2 = parentEvidence.historicalV2?.after;
  const priorOperationalV3 = parent.finalOperatingFingerprint;
  const historicalBefore = evidence.historicalV2?.before;
  const historicalAfter = evidence.historicalV2?.after;
  const operationalBefore = evidence.operationalV3?.before;
  const operationalAfter = evidence.operationalV3?.after;
  for (const [snapshot, label] of [[historicalBefore, 'historical-v2 before'], [historicalAfter, 'historical-v2 after'],
    [operationalBefore, 'operational-v3 before'], [operationalAfter, 'operational-v3 after'], [extension.finalOperatingFingerprint, 'final operating v3']]) {
    assertSnapshot(snapshot, label);
  }
  if (canonicalJson(historicalBefore) !== canonicalJson(priorHistoricalV2) ||
      canonicalJson(operationalBefore) !== canonicalJson(priorOperationalV3) ||
      canonicalJson(extension.finalOperatingFingerprint) !== canonicalJson(operationalAfter) ||
      canonicalJson(evidence.parentFinalFingerprint) !== canonicalJson(priorOperationalV3)) {
    fail('V2_FINGERPRINT_CHAIN_MISMATCH', 'V2 before fingerprints must equal the v1 final fingerprints; the v2 final must equal the v3 after snapshot.');
  }

  const rowTransitions = evidence.rowTransitions;
  const insertedRows = evidence.insertedRows;
  if (!Array.isArray(rowTransitions) || rowTransitions.length !== MASTER_DATA_TABLES.length || !insertedRows || typeof insertedRows !== 'object') {
    fail('V2_ROW_TRANSITION_INVALID', 'V2 requires row-by-row before/after hashes for all 30 protected tables.');
  }
  for (const [index, contract] of MASTER_DATA_TABLES.entries()) {
    const table = contract.table;
    const delta = EXPECTED_DELTA[table] || 0;
    const transition = rowTransitions[index];
    const inserted = insertedRows[table];
    const historicalBeforeTable = historicalBefore.tables[index];
    const historicalAfterTable = historicalAfter.tables[index];
    const operationalBeforeTable = operationalBefore.tables[index];
    const operationalAfterTable = operationalAfter.tables[index];
    if (!transition || transition.table !== table || !inserted || inserted.insertedCount !== delta ||
        historicalBeforeTable.rowCount + delta !== historicalAfterTable.rowCount ||
        operationalBeforeTable.rowCount + delta !== operationalAfterTable.rowCount ||
        canonicalJson(transition.historicalV2BeforeRowHashes) !== canonicalJson(historicalBeforeTable.rowHashes) ||
        canonicalJson(transition.historicalV2AfterRowHashes) !== canonicalJson(historicalAfterTable.rowHashes) ||
        canonicalJson(transition.operationalV3BeforeRowHashes) !== canonicalJson(operationalBeforeTable.rowHashes) ||
        canonicalJson(transition.operationalV3AfterRowHashes) !== canonicalJson(operationalAfterTable.rowHashes)) {
      fail('V2_ROW_TRANSITION_INVALID', `V2 row-by-row transition differs from its sealed table snapshot at ${table}.`);
    }
    const historicalAdded = subtractMultiset(historicalAfterTable.rowHashes, historicalBeforeTable.rowHashes, `historical-v2.${table}`);
    const operationalAdded = subtractMultiset(operationalAfterTable.rowHashes, operationalBeforeTable.rowHashes, `operational-v3.${table}`);
    const expectedHistorical = [...(inserted.historicalV2RowHashes || [])].sort();
    const expectedOperational = [...(inserted.operationalV3RowHashes || [])].sort();
    if (historicalAdded.length !== delta || operationalAdded.length !== delta ||
        canonicalJson(historicalAdded) !== canonicalJson(expectedHistorical) ||
        canonicalJson(operationalAdded) !== canonicalJson(expectedOperational) ||
        canonicalJson(transition.historicalV2InsertedRowHashes) !== canonicalJson(historicalAdded) ||
        canonicalJson(transition.operationalV3InsertedRowHashes) !== canonicalJson(operationalAdded)) {
      fail('V2_INSERT_ONLY_DELTA_INVALID', `V2 changed or omitted protected rows outside the exact inserted row set at ${table}.`);
    }
    if (delta === 0 && (historicalBeforeTable.sha256 !== historicalAfterTable.sha256 ||
        operationalBeforeTable.sha256 !== operationalAfterTable.sha256)) {
      fail('V2_UNALLOWLISTED_TABLE_CHANGED', `V2 changed a protected table outside its insert allowlist: ${table}.`);
    }
  }
  return true;
}

function getProtectedDirectory(localDataDir) {
  if (!localDataDir) fail('PROTECTED_DIRECTORY_UNAVAILABLE', 'LOCALAPPDATA root is required to read industrial extension seals.');
  return path.join(localDataDir, 'TraceFlow', 'qa-industrial');
}

function readRegularArtifact(file, { optional = false } = {}) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    fail('PROTECTED_ARTIFACT_MISSING', `Required protected artifact is unavailable: ${path.basename(file)}.`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('PROTECTED_ARTIFACT_INVALID', 'Protected industrial seal must be a regular, non-symlink file.');
  const bytes = fs.readFileSync(file);
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch { fail('PROTECTED_ARTIFACT_INVALID', `Protected industrial seal is not valid JSON: ${path.basename(file)}.`); }
  return { file, bytes, sha256: HASH(bytes), document };
}

function readAndVerifyExtensionChain({ localDataDir, expectedInstanceId } = {}) {
  const directory = getProtectedDirectory(localDataDir);
  const v1Path = v1.getExtensionArtifactPath(directory);
  const v2Path = path.join(directory, EXTENSION_FILE_NAME);
  const v1File = readRegularArtifact(v1Path, { optional: true });
  const v2File = readRegularArtifact(v2Path, { optional: true });
  if (!v1File && !v2File) return null;
  if (!v1File && v2File) fail('V2_PARENT_SEAL_MISSING', 'V2 extension exists without its required v1 parent seal.');
  v1.assertExtensionSealContract(v1File.document, { validatePriorSeal: true });
  const priorOperatingSeal = readRegularArtifact(path.join(directory, v1File.document.priorOperatingSeal.fileName));
  if (priorOperatingSeal.sha256 !== v1File.document.priorOperatingSeal.fileSha256 ||
      canonicalJson(priorOperatingSeal.document) !== canonicalJson(v1File.document.priorOperatingSeal.document)) {
    fail('PRIOR_OPERATING_SEAL_CHANGED', 'The original operating seal file no longer matches its preserved v1 reference.');
  }
  const pinned = transition.loadPinnedBaseline(directory);
  const historical = v1File.document.priorOperatingSeal.document.transitionEvidence?.historicalBaselineV2;
  if (pinned.fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      historical?.totalMasterRows !== pinned.baseline.totalMasterRows ||
      historical?.globalMasterDataSha256 !== pinned.baseline.globalMasterDataSha256) {
    fail('HISTORICAL_BASELINE_FILE_MISMATCH', 'The pinned original historical baseline differs from the preserved v1 lineage.');
  }
  const verifiedV1 = { document: v1File.document, file: v1File.file, fileSha256: v1File.sha256 };
  if (verifiedV1.fileSha256 !== v1File.sha256 || canonicalJson(verifiedV1.document) !== canonicalJson(v1File.document)) {
    fail('V1_PARENT_SEAL_RACE', 'V1 extension changed while the extension chain was being verified.');
  }
  const instanceId = String(expectedInstanceId || '').trim();
  if (instanceId && verifiedV1.document.target?.instanceId !== instanceId) {
    fail('V1_INSTANCE_MISMATCH', 'V1 extension belongs to a different configured industrial QA instance.');
  }
  if (!v2File) return { ...verifiedV1, version: 1, chainVersion: 1 };
  assertV2ExtensionChain({ parentArtifact: verifiedV1, parentBytes: v1File.bytes, extension: v2File.document, expectedInstanceId: instanceId });
  return {
    document: v2File.document,
    file: v2File.file,
    fileSha256: v2File.sha256,
    version: 2,
    chainVersion: 2,
    parent: verifiedV1,
    finalOperatingFingerprint: v2File.document.finalOperatingFingerprint,
  };
}

function assertLiveFingerprintMatchesExtension(liveFingerprint, artifact) {
  const document = artifact?.document || artifact;
  const expected = document?.finalOperatingFingerprint;
  if (!expected) fail('V2_FINAL_FINGERPRINT_MISSING', 'Verified extension chain has no final operating fingerprint.');
  const differences = admin.compareFingerprint(liveFingerprint, expected);
  if (differences.length) fail('FINGERPRINT_MISMATCH', `Live operational v3 differs from the sealed extension chain: ${differences.join('; ')}.`);
  return true;
}

module.exports = {
  CONTRACT_VERSION,
  EXTENSION_FORMAT,
  EXTENSION_FILE_NAME,
  EXTENSION_NAMESPACE_PREFIX,
  V2_INSERT_ALLOWLIST,
  EXPECTED_DELTA,
  HASH_PATTERN,
  canonicalJson,
  payloadSha256,
  sealExtension,
  verifyExtensionSeal,
  normalizeExecutionKey,
  buildFixtureCatalog,
  assertFixtureCatalog,
  assertV2ExtensionChain,
  readAndVerifyExtensionChain,
  assertLiveFingerprintMatchesExtension,
  getProtectedDirectory,
  readRowHashSnapshots: v1.readRowHashSnapshots,
};
