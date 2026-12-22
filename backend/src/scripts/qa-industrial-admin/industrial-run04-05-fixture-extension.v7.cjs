'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const v8 = require('./industrial-run12-fixture-extension.v8.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const FILE = 'industrial-run04-05-fixture-extension.v7.json';
const DELTAS = Object.freeze({ material_codes: 6, materials: 6, formulas: 1, formula_ingredients: 6, extrusoras_formulas: 1, pti_products: 1 });
function check(ok, message) { if (!ok) throw Object.assign(new Error(`RUN04/05 v7: ${message}`), { code: 'RUN0405_V7_BLOCKED' }); }
function buildCatalog(executionKey) {
  const base = v5.buildCatalog(executionKey), key = base.executionKey;
  const token = crypto.createHash('sha256').update('RUN0405:' + key).digest('hex').slice(0, 12).toUpperCase();
  const fixtureNamespace = `TEST_ONLY:TF-EXTRUDER-V7-${key}`;
  return { executionKey: key, fixtureNamespace, color: 'AZUL', batchSizeKg: 500,
    materials: base.materials.map((m, i) => ({ code: `TESTONLY-V7-MP-${token}-${i + 1}`, consecutive: `V7${token.slice(0, 5)}${i + 1}`,
      internal_code: `MP-TEST-ONLY-V7-${token}-${i + 1}`, name: `TEST_ONLY RUN04-05 materia ${i + 1} ${token}`,
      description: `${fixtureNamespace}; TEST_ONLY raw material fixture; no customer equivalence.`, quantity: m.quantity, percentage: m.percentage })),
    // The backend's real client-formula resolver only exposes formulas with
    // the canonical F-EXT-CUSTOM- prefix. Keep the synthetic identity while
    // honoring that existing resolver contract.
    formulaCode: `F-EXT-CUSTOM-TESTONLY-V7-${token}`, ptiCode: `TEST_ONLY_V7_PTI_${token}` };
}
function assertTransition(before, after, inserted) {
  check(inserted && Object.keys(inserted).length === Object.keys(DELTAS).length && Object.keys(inserted).every(t => Object.hasOwn(DELTAS, t)), 'insert set invalid');
  for (const [kind, version] of [['historicalV2', 2], ['operationalV3', 3]]) {
    v3.assertCompleteSnapshot(before?.[kind], 'before ' + kind, version);
    v3.assertCompleteSnapshot(after?.[kind], 'after ' + kind, version);
    for (const contract of MASTER_DATA_TABLES) {
      const table = contract.table, a = before[kind].tables.find(t => t.table === table), b = after[kind].tables.find(t => t.table === table);
      const rows = inserted[table] || [], count = DELTAS[table] || 0;
      check(Array.isArray(rows) && rows.length === count && rows.every(r => Number.isSafeInteger(Number(r.id)) && Number(r.id) > 0) &&
        new Set(rows.map(r => Number(r.id))).size === count, 'invalid rows ' + table);
      const cols = kind === 'historicalV2' ? a.protectedColumns : (contract.immutableCols || contract.protectedColumns);
      const expected = rows.map(r => v3.hashTableProjection(r, cols)).sort();
      const actual = v3.subtractMultiset(b.rowHashes, a.rowHashes, `${kind}.${table}`);
      check(v3.canonicalJson(actual) === v3.canonicalJson(expected) && b.rowCount === a.rowCount + count && (count !== 0 || a.sha256 === b.sha256), 'unexpected change ' + table);
    }
  }
}
function evidenceFor(c, r, refs) {
  const one = t => { check(r[t]?.length === 1, 'one ' + t + ' required'); return r[t][0]; };
  const formula = one('formulas'), pti = one('pti_products'), matrix = one('extrusoras_formulas');
  check(refs.extruderCode === 'EXT-04' && Number(refs.machineNumber) === 4 && refs.ptiDestination === 'TELARES_ROLLO' &&
    r.materials?.length === 6 && r.material_codes?.length === 6 && r.formula_ingredients?.length === 6 &&
    r.materials.every((m, i) => m.internal_code === c.materials[i].internal_code && m.name === c.materials[i].name &&
      m.description === c.materials[i].description && r.material_codes[i].code === c.materials[i].code && Number(m.material_code_id) === Number(r.material_codes[i].id) &&
      Number(r.formula_ingredients[i].material_id) === Number(m.id) && Number(r.formula_ingredients[i].formula_id) === Number(formula.id) &&
      Number(r.formula_ingredients[i].quantity) === c.materials[i].quantity && Number(r.formula_ingredients[i].percentage) === c.materials[i].percentage && r.formula_ingredients[i].unit === 'KG') &&
    Number(matrix.formula_id) === Number(formula.id) && Number(matrix.extruder_id) === Number(refs.extruderId) && matrix.is_allowed === true &&
    formula.code === c.formulaCode && Number(formula.batch_size_kg) === 500 && Number(formula.expected_yield_kg) === 500 &&
    v3.canonicalJson(formula.allowed_extruders) === v3.canonicalJson([Number(refs.extruderId)]) && pti.code === c.ptiCode &&
    Number(pti.formula_id) === Number(formula.id) && Number(pti.extrusion_machine_id) === Number(refs.extruderId) &&
    Number(pti.unit_weight_kg) === 1 && Number(pti.empty_spool_weight_kg) === 0.1 && pti.unit_weight_includes_spool_tare === true && pti.is_active === true,
  'fixture links differ');
  const run0405 = { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: c.fixtureNamespace, executionKey: c.executionKey,
    materialIds: r.materials.map(m => Number(m.id)), formulaId: Number(formula.id), formulaCode: formula.code,
    ptiProductId: Number(pti.id), ptiCode: pti.code, extruderId: Number(refs.extruderId), extruderCode: refs.extruderCode, color: 'AZUL', batchSizeKg: 500 };
  return { scenarios: { run0405 }, fixtureCatalog: c, insertedRecordIds: { materialIds: run0405.materialIds },
    insertedRecords: { ingredients: r.formula_ingredients } };
}
function assertDocument(doc, parent, instanceId) {
  check(parent?.document?.format === 'traceflow-run12-fixture-extension' && parent.document.version === 8 &&
    v3.verifyExtensionSeal(parent.document) && /^[a-f0-9]{64}$/i.test(String(parent.fileSha256 || '')) &&
    doc?.format === 'traceflow-run04-05-fixture-extension' && doc.version === 7 && doc.status === 'SEALED' && v3.verifyExtensionSeal(doc) &&
    doc.parentFileSha256 === parent.fileSha256 && doc.target?.instanceId === instanceId && Object.entries(TARGET_IDENTITY).every(([k, v]) => doc.target[k] === v) &&
    doc.guards?.before === 60 && doc.guards?.after === 60 && doc.transaction?.isolation === 'SERIALIZABLE' && doc.transaction?.insertOnly === true &&
    doc.transaction?.existingRowsChanged === false && v3.canonicalJson(doc.before) === v3.canonicalJson(parent.document.after), 'invalid seal or parent');
  check(['familyId', 'unitId', 'subareaId'].every(k => Number(doc.references?.[k]) > 0 && Number(doc.references[k]) === Number(parent.document.references[k])), 'reference mismatch');
  check(v3.canonicalJson(doc.catalog) === v3.canonicalJson(buildCatalog(doc.catalog.executionKey)), 'catalog mismatch');
  assertTransition(doc.before, doc.after, doc.inserted);
  check(v3.canonicalJson(doc.extensionEvidence) === v3.canonicalJson(evidenceFor(doc.catalog, doc.inserted, doc.references)), 'evidence mismatch');
  return true;
}
function readV7({ localDataDir = process.env.LOCALAPPDATA, expectedInstanceId } = {}) {
  check(localDataDir && expectedInstanceId, 'protected store and instance required');
  const parent = v8.readV8({ localDataDir, expectedInstanceId }), root = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const file = path.join(root, FILE), stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === fs.realpathSync(root), 'invalid protected file');
  const bytes = fs.readFileSync(file), document = JSON.parse(bytes); assertDocument(document, parent, expectedInstanceId);
  return { document, parent, file, fileSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
module.exports = { FILE, DELTAS, check, buildCatalog, evidenceFor, assertTransition, assertDocument, readV7, readAndVerifyExtensionChainV7: readV7 };
