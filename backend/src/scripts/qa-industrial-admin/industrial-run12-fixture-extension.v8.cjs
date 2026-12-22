'use strict';
// Offline schema for an append-only UI-visible formula layered on the exact
// RUN-12 V6 materials. Importing this module performs no I/O to PostgreSQL.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v6 = require('./industrial-extruder-fixture-extension.v6.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const FILE = 'industrial-run12-fixture-extension.v8.json';
const DELTAS = Object.freeze({ formulas: 1, formula_ingredients: 6, extrusoras_formulas: 1,
  pti_products: 1, production_boms: 1, production_bom_items: 1, looms: 1 });
const CATALOG_KEYS = Object.freeze(['executionKey','namespace','sourceV6Sha256','sourceFormulaId','sourceFormulaCode',
  'formulaCode','ptiCode','bomCode','loomCode','color','batchSizeKg','materials','route','measurements','output']);
const MATERIAL_KEYS = Object.freeze(['materialId','sourceIngredientId','internalCode','quantity','percentage','unit']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function check(ok, message) {
  if (!ok) throw Object.assign(new Error('RUN-12 V8 blocked: ' + message), { code: 'RUN12_V8_BLOCKED' });
}
function assertCatalogShape(catalog) {
  check(catalog && v3.canonicalJson(Object.keys(catalog).sort()) ===
    v3.canonicalJson([...CATALOG_KEYS].sort()) && Array.isArray(catalog.materials) &&
    catalog.materials.every(row => v3.canonicalJson(Object.keys(row).sort()) ===
      v3.canonicalJson([...MATERIAL_KEYS].sort())) &&
    v3.canonicalJson(Object.keys(catalog.output || {}).sort()) ===
      v3.canonicalJson(['productName','outputWidthValue','outputWidthUnit','outputWeightKg','targetWidthCm',
        'targetWeightGPerM','outputQuantity','outputUnit','standardOutputMeters','fabricType'].sort()),
  'catalog contains an undocumented field or is missing a sealed V8 field');
  return catalog;
}
function buildCatalog(executionKey, sourceV6) {
  check(UUID.test(String(executionKey || '')) && sourceV6?.document?.version === 6, 'exact V6 source and execution UUID required');
  const source = sourceV6.document, token = crypto.createHash('sha256')
    .update('RUN12-V8\n' + String(executionKey).toUpperCase() + '\n' + sourceV6.fileSha256).digest('hex').slice(0, 12).toUpperCase();
  return assertCatalogShape({ executionKey: String(executionKey).toUpperCase(), namespace: `TEST_ONLY:TF-RUN-12-V8-${String(executionKey).toUpperCase()}`,
    sourceV6Sha256: sourceV6.fileSha256, sourceFormulaId: Number(source.inserted.formulas[0].id),
    sourceFormulaCode: source.catalog.formulaCode, formulaCode: `F-EXT-CUSTOM-TESTONLY-V8-${token}`,
    ptiCode: `TEST_ONLY_V8_PTI_${token}`, bomCode: `TEST_ONLY_V8_BOM_${token}`,
    loomCode: `TEST_ONLY_V8_LOOM_${token}`, color: source.catalog.color, batchSizeKg: 500,
    materials: source.catalog.materials.map((m, i) => ({ materialId: Number(source.inserted.materials[i].id),
      sourceIngredientId: Number(source.inserted.formula_ingredients[i].id),
      internalCode: m.internalCode, quantity: Number(m.quantity), percentage: Number(m.percentage), unit: 'KG' })),
    route: source.catalog.route, measurements: source.catalog.measurements,
    output: { productName: 'TEST_ONLY V8 rollo AZUL', outputWidthValue: 50, outputWidthUnit: 'CM',
      outputWeightKg: 6.5, targetWidthCm: 50, targetWeightGPerM: 65, outputQuantity: 1, outputUnit: 'ROLLO',
      standardOutputMeters: 100, fabricType: 'TUBULAR' } });
}
function assertTransition(before, after, inserted) {
  check(inserted && Object.keys(inserted).length === Object.keys(DELTAS).length &&
    Object.keys(inserted).every(t => Object.hasOwn(DELTAS, t)), 'insert set outside V8 allowlist');
  for (const [kind, version] of [['historicalV2', 2], ['operationalV3', 3]]) {
    v3.assertCompleteSnapshot(before?.[kind], 'before ' + kind, version);
    v3.assertCompleteSnapshot(after?.[kind], 'after ' + kind, version);
    for (const contract of MASTER_DATA_TABLES) {
      const table = contract.table, a = before[kind].tables.find(t => t.table === table), b = after[kind].tables.find(t => t.table === table);
      const rows = inserted[table] || [], count = DELTAS[table] || 0;
      check(Array.isArray(rows) && rows.length === count && rows.every(r => Number.isSafeInteger(Number(r.id)) && Number(r.id) > 0) &&
        new Set(rows.map(r => Number(r.id))).size === count, 'unexpected inserted rows in ' + table);
      const cols = kind === 'historicalV2' ? a.protectedColumns : (contract.immutableCols || contract.protectedColumns);
      const expected = rows.map(r => v3.hashTableProjection(r, cols)).sort();
      const actual = v3.subtractMultiset(b.rowHashes, a.rowHashes, kind + '.' + table);
      check(v3.canonicalJson(actual) === v3.canonicalJson(expected) && b.rowCount === a.rowCount + count &&
        (count !== 0 || a.sha256 === b.sha256), 'unexpected transition in ' + kind + '.' + table);
    }
  }
}
function scenarioFor(catalog, inserted, refs) {
  return { runId: 'RUN-12', executionKey: catalog.executionKey, namespace: catalog.namespace,
    fixtureNamespace: catalog.namespace, sourceV6Sha256: catalog.sourceV6Sha256,
    sourceFormulaId: catalog.sourceFormulaId, sourceFormulaCode: catalog.sourceFormulaCode,
    materialIds: catalog.materials.map(m => m.materialId), formulaId: Number(inserted.formulas[0].id),
    formulaCode: catalog.formulaCode, ptiProductId: Number(inserted.pti_products[0].id), ptiCode: catalog.ptiCode,
    bomId: Number(inserted.production_boms[0].id), loomId: Number(inserted.looms[0].id),
    extruderId: Number(refs.extruderId), extruderCode: refs.extruderCode, color: catalog.color,
    batchSizeKg: 500, ingredientParity: catalog.materials.map(m => ({ materialId: m.materialId,
      sourceIngredientId: m.sourceIngredientId, quantity: m.quantity, percentage: m.percentage, unit: m.unit })) };
}
function assertDocument(doc, parent, instanceId) {
  check(doc?.format === 'traceflow-run12-fixture-extension' && doc.version === 8 && doc.status === 'SEALED' &&
    v3.verifyExtensionSeal(doc) && doc.parentFileSha256 === parent.fileSha256 &&
    doc.target?.instanceId === instanceId && Object.entries(TARGET_IDENTITY).every(([k, v]) => doc.target[k] === v) &&
    doc.guards?.before === 60 && doc.guards?.after === 60 && doc.transaction?.isolation === 'SERIALIZABLE' &&
    doc.transaction?.insertOnly === true && doc.transaction?.existingRowsChanged === false &&
    v3.canonicalJson(doc.before) === v3.canonicalJson(parent.document.after), 'seal, parent, guard or insert-only contract invalid');
  check(['familyId', 'unitId', 'subareaId', 'extruderId'].every(k =>
    Number(doc.references?.[k]) > 0 && Number(doc.references[k]) === Number(parent.document.references?.[k])) &&
    doc.references.extruderCode === 'EXT-05' && Number(doc.references.machineNumber) === 5 &&
    doc.references.ptiDestination === 'TELARES_ROLLO' &&
    Number(doc.references.machineFingerprint?.id) === Number(doc.references.extruderId) &&
    doc.references.machineFingerprint?.code === 'EXT-05' &&
    Number(doc.references.machineFingerprint?.machine_number) === 5 &&
    doc.references.machineFingerprint?.is_active === true &&
    doc.references.machineFingerprint?.status === 'ACTIVE' &&
    doc.references.machineFingerprint?.telares_subarea_code === 'TELARES_ROLLO',
  'V6 reference binding mismatch');
  check(v3.canonicalJson(doc.catalog) === v3.canonicalJson(buildCatalog(doc.catalog.executionKey, parent)) &&
    doc.catalog.sourceV6Sha256 === parent.fileSha256, 'catalog source hash or deterministic identity mismatch');
  assertCatalogShape(doc.catalog);
  assertTransition(doc.before, doc.after, doc.inserted);
  const c = doc.catalog, r = doc.inserted, f = r.formulas?.[0], pti = r.pti_products?.[0], matrix = r.extrusoras_formulas?.[0];
  const bom = r.production_boms?.[0], item = r.production_bom_items?.[0], loom = r.looms?.[0];
  check(v3.canonicalJson(doc.scenario) === v3.canonicalJson(scenarioFor(c, r, doc.references)) &&
    r.formulas.length === 1 && r.formula_ingredients.length === 6 && r.extrusoras_formulas.length === 1 &&
    r.pti_products.length === 1 && r.production_boms.length === 1 && r.production_bom_items.length === 1 && r.looms.length === 1 &&
    f.code === c.formulaCode && f.code.startsWith('F-EXT-CUSTOM-') && f.is_active === true &&
    Number(f.batch_size_kg) === 500 && Number(f.expected_yield_kg) === 500 && Number(f.expected_yield_pieces) === 500 &&
    f.extruder_assignment_mode === parent.document.inserted.formulas[0].extruder_assignment_mode &&
    v3.canonicalJson(f.restricted_extruders) === v3.canonicalJson(parent.document.inserted.formulas[0].restricted_extruders || []) &&
    v3.canonicalJson(f.allowed_extruders) === v3.canonicalJson([Number(doc.references.extruderId)]) &&
    Number(f.cost_index) === Number(parent.document.inserted.formulas[0].cost_index) &&
    r.formula_ingredients.every((x, i) => Number(x.formula_id) === Number(f.id) &&
      Number(x.material_id) === c.materials[i].materialId && Number(x.quantity) === c.materials[i].quantity &&
      Number(x.percentage) === c.materials[i].percentage &&
      x.unit === parent.document.inserted.formula_ingredients[i].unit &&
      (x.equivalence_tag_id ?? null) === (parent.document.inserted.formula_ingredients[i].equivalence_tag_id ?? null) &&
      Boolean(x.is_restricted_on_machine_4) === Boolean(parent.document.inserted.formula_ingredients[i].is_restricted_on_machine_4) &&
      v3.canonicalJson(x.restricted_machine_ids || []) === v3.canonicalJson(parent.document.inserted.formula_ingredients[i].restricted_machine_ids || [])) &&
    pti.code === c.ptiCode && pti.is_active === true && Number(pti.formula_id) === Number(f.id) &&
    Number(pti.extrusion_machine_id) === Number(doc.references.extruderId) &&
    pti.telares_subarea_code === doc.references.ptiDestination &&
    Number(pti.unit_weight_kg) === Number(parent.document.inserted.pti_products[0].unit_weight_kg) &&
    Number(pti.empty_spool_weight_kg) === Number(parent.document.inserted.pti_products[0].empty_spool_weight_kg) &&
    pti.unit_weight_includes_spool_tare === parent.document.inserted.pti_products[0].unit_weight_includes_spool_tare &&
    pti.tape_type === parent.document.inserted.pti_products[0].tape_type &&
    Number(pti.denier) === Number(parent.document.inserted.pti_products[0].denier) &&
    Number(pti.tape_count) === Number(parent.document.inserted.pti_products[0].tape_count) &&
    Number(pti.tape_count_tolerance) === Number(parent.document.inserted.pti_products[0].tape_count_tolerance) &&
    Number(pti.tape_width_mm) === Number(parent.document.inserted.pti_products[0].tape_width_mm) &&
    Number(pti.transformed_cost_index) === Number(parent.document.inserted.pti_products[0].transformed_cost_index) &&
    Number(matrix.formula_id) === Number(f.id) && Number(matrix.extruder_id) === Number(doc.references.extruderId) && matrix.is_allowed === true &&
    bom.code === c.bomCode && bom.is_active === true && bom.is_provisional === false &&
    Number(item.bom_id) === Number(bom.id) && Number(item.pti_product_id) === Number(pti.id) &&
    loom.code === c.loomCode && loom.is_active === true && Number(loom.current_bom_id) === Number(bom.id) &&
    Number(loom.subarea_id) === Number(doc.references.subareaId) &&
    v3.canonicalJson(bom.default_route) === v3.canonicalJson(c.route) &&
    v3.canonicalJson(loom.supported_pti_types) === v3.canonicalJson([Number(pti.id)]) &&
    v3.canonicalJson(loom.supported_bom_ids) === v3.canonicalJson([Number(bom.id)]),
  'custom formula, source-material parity, PTI, BOM or loom links invalid');
  return true;
}
function readV8({ localDataDir = process.env.LOCALAPPDATA, expectedInstanceId } = {}) {
  check(localDataDir && expectedInstanceId, 'protected store and target instance required');
  const parent = v6.readV6({ localDataDir, expectedInstanceId });
  const root = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const file = path.join(root, FILE), stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === fs.realpathSync(root),
    'invalid protected V8 file');
  const bytes = fs.readFileSync(file), document = JSON.parse(bytes);
  assertDocument(document, parent, expectedInstanceId);
  return { document, parent, file, fileSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
function resolveRunPlan(chain, runId, executionKey) {
  const doc = chain?.document, c = doc?.catalog, r = doc?.references, inserted = doc?.inserted;
  check(['RUN-12', 'RUN-13'].includes(runId) && doc?.status === 'SEALED' && v3.verifyExtensionSeal(doc) &&
    UUID.test(String(executionKey || '')) && doc?.scenario?.executionKey === c.executionKey &&
    doc.scenario?.sourceV6Sha256 === c.sourceV6Sha256 && c.namespace === `TEST_ONLY:TF-RUN-12-V8-${c.executionKey}` &&
    inserted?.materials === undefined && inserted?.formulas?.length === 1 && inserted?.formula_ingredients?.length === 6 &&
    inserted?.pti_products?.length === 1 && inserted?.extrusoras_formulas?.length === 1 &&
    inserted?.production_boms?.length === 1 && inserted?.looms?.length === 1, 'sealed V8 RUN-12 source required');
  check(doc.scenario?.formulaId === Number(inserted.formulas[0].id) &&
    doc.scenario?.formulaCode === c.formulaCode && doc.scenario?.ptiProductId === Number(inserted.pti_products[0].id) &&
    v3.canonicalJson(doc.scenario?.materialIds) === v3.canonicalJson(c.materials.map(m => Number(m.materialId))),
    'sealed V8 scenario identity differs');
  const operationNamespace = `TEST_ONLY:TF-${runId}-${String(executionKey).toUpperCase()}`;
  return Object.freeze({ runId, executionKey: String(executionKey).toUpperCase(),
    fixtureNamespace: operationNamespace, namespace: operationNamespace, catalogNamespace: c.namespace,
    extruderId: Number(r.extruderId), bomId: Number(inserted.production_boms[0].id), bomCode: c.bomCode,
    loomId: Number(inserted.looms[0].id), loomCode: c.loomCode, subareaId: Number(r.subareaId),
    references: Object.freeze({ materialIds: Object.freeze(c.materials.map(m => Number(m.materialId))),
      bomId: Number(inserted.production_boms[0].id), loomId: Number(inserted.looms[0].id),
      subareaId: Number(r.subareaId) }),
    source: Object.freeze({ formulaId: Number(inserted.formulas[0].id), formulaCode: c.formulaCode,
      ptiProductId: Number(inserted.pti_products[0].id), ptiCode: c.ptiCode, color: c.color,
      batchSizeKg: 500, containerCount: 1, materialIds: Object.freeze(c.materials.map(m => Number(m.materialId))) }) });
}
function resolveRun12Plan(chain, executionKey) { return resolveRunPlan(chain, 'RUN-12', executionKey); }
module.exports = { FILE, DELTAS, CATALOG_KEYS, MATERIAL_KEYS, check, assertCatalogShape, buildCatalog, assertTransition, scenarioFor, assertDocument, readV8,
  resolveRun12Plan, resolveRunPlan };
