'use strict';

// Offline contract for an append-only RUN-01 catalog. Importing never connects.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v4 = require('./industrial-role-baseline-extension.v4.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const FILE = 'industrial-run01-catalog-extension.v5.json';
const DELTAS = Object.freeze({ material_codes: 6, materials: 6, formulas: 1, formula_ingredients: 6,
  extrusoras_formulas: 1, pti_products: 1, production_boms: 1, production_bom_items: 1, looms: 1 });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function check(ok, message) { if (!ok) throw Object.assign(new Error(`RUN-01 v5: ${message}`), { code: 'RUN01_V5_INVALID' }); }
const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');

function buildCatalog(executionKey) {
  check(UUID.test(String(executionKey || '')), 'a unique execution UUID is required.');
  const key = String(executionKey).toUpperCase();
  const token = hash(key).slice(0, 12).toUpperCase();
  const letters = [...token].map((x) => String.fromCharCode(65 + parseInt(x, 16))).join('');
  const namespace = `TEST_ONLY:TF-RUN-01-${key}`;
  const quantities = [250, 75, 60, 50, 40, 25];
  const materials = quantities.map((quantity, i) => ({ code: `TESTONLY-MP-${token}-${i + 1}`,
    internalCode: `MP-TEST-ONLY-${token}-${String(i + 1).padStart(3, '0')}`, consecutive: `R${token.slice(0, 6)}${i + 1}`,
    name: `TEST_ONLY RUN-01 materia ${i + 1} ${token}`, quantity, percentage: quantity / 5 }));
  const measurements = { provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false, outputQuantity: 1,
    outputMeters: 100, outputWeightKg: 6.5,
    measurement: { kind: 'output', unit: 'kg', value: 6.5, provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false,
      reference: `TEST_ONLY_SCALE_RUN01_OUTPUT_${token}` },
    rackIngress: { kind: 'rack-ingress', provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false,
      quantitySpools: 8, ptiUnitWeightGrossKg: 1, ptiSpoolTareKg: 0.1, ptiNetMaterialWeightKg: 0.9,
      rackTareWeightKg: 1, rackGrossWeightKg: 9, ptiGrossTotalKg: 8, ptiSpoolTareTotalKg: 0.8, ptiNetMaterialTotalKg: 7.2,
      grossScaleReference: `TEST_ONLY_SCALE_RUN01_RACK_GROSS_${token}`, tareScaleReference: `TEST_ONLY_SCALE_RUN01_RACK_TARE_${token}` },
    drain: { kind: 'rack-ingress-drain', provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false,
      pieces: 547, netWeightKg: 492.3, estimatedScrapWeightKg: 0.5, remainingKg: 0,
      scrapReason: 'DESPERDICIO_OPERATIVO', rackCount: 6, rackCapacityPieces: 100,
      reference: `TEST_ONLY_SCALE_RUN01_DRAIN_${token}` },
    rollClose: { kind: 'roll-close', provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false, outputQuantity: 1,
      outputMeters: 100, outputWeightKg: 6.5, scrapWeightKg: 0, remainingWipKg: 0.7, inputNetKg: 7.2,
      scrapDecision: 'NO_SCRAP_TEST_ONLY', outputScaleReference: `TEST_ONLY_SCALE_RUN01_ROLL_${token}` } };
  return { executionKey: key, namespace, materials, formulaCode: `F-EXT-TESTONLY-RUN01-${token}`,
    ptiCode: `TEST_ONLY_RUN01_PTI_${token}`, bomCode: `TEST_ONLY_RUN01_BOM_${token}`,
    loomCode: `TEST_ONLY_RUN_ONE_LOOM_${letters}`, color: 'AZUL',
    route: ['TELARES', 'LAMINADO', 'CORTE'], measurements };
}

function assertTransition(before, after, inserted) {
  check(inserted && Object.keys(inserted).length === Object.keys(DELTAS).length &&
    Object.keys(inserted).every((table) => Object.hasOwn(DELTAS, table)), 'inserted tables differ from the exact allowlist.');
  const result = {};
  for (const [kind, version] of [['historicalV2', 2], ['operationalV3', 3]]) {
    v3.assertCompleteSnapshot(before?.[kind], `before ${kind}`, version);
    v3.assertCompleteSnapshot(after?.[kind], `after ${kind}`, version);
    for (const contract of MASTER_DATA_TABLES) {
      const table = contract.table;
      const a = before[kind].tables.find((t) => t.table === table);
      const b = after[kind].tables.find((t) => t.table === table);
      const rows = inserted?.[table] || [];
      const count = DELTAS[table] || 0;
      check(Array.isArray(rows) && rows.length === count, `unexpected insert count at ${table}.`);
      check(rows.every((r) => Number.isSafeInteger(Number(r.id)) && Number(r.id) > 0) &&
        new Set(rows.map((r) => Number(r.id))).size === rows.length, `invalid inserted identity at ${table}.`);
      const cols = kind === 'historicalV2' ? a.protectedColumns : (contract.immutableCols || contract.protectedColumns);
      check(Array.isArray(cols) && cols.length > 0, `missing projection for ${table}.`);
      const expected = rows.map((row) => v3.hashTableProjection(row, cols)).sort();
      const actual = v3.subtractMultiset(b.rowHashes, a.rowHashes, `${kind}.${table}`);
      check(v3.canonicalJson(actual) === v3.canonicalJson(expected) && b.rowCount === a.rowCount + count &&
        (count !== 0 || a.sha256 === b.sha256), `existing or unexpected rows changed at ${kind}.${table}.`);
      result[table] = count;
    }
  }
  return result;
}

function scenarioFor(catalog, inserted, references) {
  const one = (table) => { check(inserted[table]?.length === 1, `one ${table} required.`); return inserted[table][0]; };
  const formula = one('formulas'), pti = one('pti_products'), bom = one('production_boms');
  const item = one('production_bom_items'), loom = one('looms');
  const materials = inserted.materials || [], codes = inserted.material_codes || [], ingredients = inserted.formula_ingredients || [];
  const matrix = one('extrusoras_formulas');
  check(materials.length === 6 && codes.length === 6 && ingredients.length === 6 && materials.every((m, i) =>
    m.internal_code === catalog.materials[i].internalCode && codes[i].code === catalog.materials[i].code &&
    Number(m.material_code_id) === Number(codes[i].id) && Number(ingredients[i].material_id) === Number(m.id) &&
    Number(ingredients[i].formula_id) === Number(formula.id) && Number(ingredients[i].quantity) === catalog.materials[i].quantity &&
    ingredients[i].unit === 'KG') && Number(matrix.formula_id) === Number(formula.id) &&
    Number(matrix.extruder_id) === Number(references.extruderId) && matrix.is_allowed === true &&
    Number(formula.batch_size_kg) === 500 && Number(formula.expected_yield_pieces) === 500 &&
    Number(pti.unit_weight_kg) === 1 && Number(pti.empty_spool_weight_kg) === 0.1 && pti.unit_weight_includes_spool_tare === true &&
    pti.telares_subarea_code === 'TR' && pti.is_active === true && bom.is_active === true && bom.is_provisional === false &&
    v3.canonicalJson(bom.default_route) === v3.canonicalJson(catalog.route) &&
    v3.canonicalJson(bom.allowed_routes) === v3.canonicalJson([catalog.route]) &&
    v3.canonicalJson(loom.supported_pti_types) === v3.canonicalJson([Number(pti.id)]) &&
    v3.canonicalJson(loom.supported_bom_ids) === v3.canonicalJson([Number(bom.id)]) && loom.is_active === true,
  'inserted recipe, PTI or loom compatibility differs.');
  check(formula.code === catalog.formulaCode && pti.code === catalog.ptiCode && Number(pti.formula_id) === Number(formula.id) &&
    bom.code === catalog.bomCode && Number(item.bom_id) === Number(bom.id) && Number(item.pti_product_id) === Number(pti.id) &&
    loom.code === catalog.loomCode && Number(loom.current_bom_id) === Number(bom.id) && Number(loom.subarea_id) === Number(references.subareaId),
  'catalog links do not match.');
  return { namespace: catalog.namespace, executionKey: catalog.executionKey, materialIds: inserted.materials.map((r) => Number(r.id)),
    formulaId: Number(formula.id), formulaCode: formula.code, ptiProductId: Number(pti.id), ptiCode: pti.code,
    bomId: Number(bom.id), bomItemId: Number(item.id), bomCode: bom.code, loomId: Number(loom.id), loomCode: loom.code,
    extruderId: Number(references.extruderId), subareaId: Number(references.subareaId), unitId: Number(references.unitId),
    measurements: catalog.measurements };
}

function assertDocument(doc, parent, instanceId) {
  check(doc?.format === 'traceflow-industrial-run01-catalog-extension' && doc.version === 5 && doc.status === 'SEALED' &&
    v3.verifyExtensionSeal(doc) && doc.parentFileSha256 === parent?.fileSha256 && doc.target?.instanceId === instanceId && UUID.test(String(instanceId || '')) &&
    Object.entries(TARGET_IDENTITY).every(([k, v]) => doc.target?.[k] === v) && doc.guards?.before === 60 && doc.guards?.after === 60 &&
    doc.transaction?.isolation === 'SERIALIZABLE' && doc.transaction?.insertOnly === true &&
    doc.transaction?.existingRowsChanged === false, 'invalid seal or parent.');
  check(v3.canonicalJson(doc.before) === v3.canonicalJson(parent.document.after), 'before snapshot does not match v4.');
  const refs = v3.getRun06V2References(parent.parent.parent.document);
  const priorSubareaId = parent.parent.document.extensionEvidence?.references?.subareaId;
  check(Number(doc.references?.extruderId) === refs.sourceExtruderId && Number(doc.references?.unitId) === refs.unitId &&
    Number(doc.references?.familyId) === refs.familyId && Number(doc.references?.subareaId) === Number(priorSubareaId) &&
    Number(priorSubareaId) > 0, 'reference identities do not match the sealed parent.');
  const catalog = buildCatalog(doc.scenario?.executionKey);
  check(v3.canonicalJson(catalog) === v3.canonicalJson(doc.catalog), 'catalog differs from deterministic contract.');
  assertTransition(doc.before, doc.after, doc.inserted);
  check(v3.canonicalJson(scenarioFor(catalog, doc.inserted, doc.references)) === v3.canonicalJson(doc.scenario), 'scenario binding differs.');
  return true;
}

function readV5({ localDataDir = process.env.LOCALAPPDATA, expectedInstanceId } = {}) {
  check(localDataDir && expectedInstanceId, 'protected store and instance required.');
  const parent = v4.readV4({ localDataDir, expectedInstanceId });
  const root = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const file = path.join(root, FILE), stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === fs.realpathSync(root), 'protected file invalid.');
  const bytes = fs.readFileSync(file), document = JSON.parse(bytes);
  assertDocument(document, parent, expectedInstanceId);
  return { document, parent, file, fileSha256: hash(bytes) };
}

module.exports = { FILE, DELTAS, buildCatalog, assertTransition, scenarioFor, assertDocument, readV5 };
