'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const FILE = 'industrial-extruder-fixture-extension.v6.json';
const DELTAS = Object.freeze({ material_codes: 6, materials: 6, formulas: 1, formula_ingredients: 6, extrusoras_formulas: 1, pti_products: 1, production_boms: 1, production_bom_items: 1, looms: 1 });
function check(ok, message) { if (!ok) throw Object.assign(new Error(`Extruder v6: ${message}`), { code: 'EXTRUDER_V6_BLOCKED' }); }
function buildCatalog(executionKey) {
  const c = v5.buildCatalog(executionKey);
  const token = crypto.createHash('sha256').update(c.executionKey).digest('hex').slice(0, 12).toUpperCase();
  return { executionKey: c.executionKey, namespace: `TEST_ONLY:TF-EXTRUDER-V6-${c.executionKey}`,
    materials: c.materials.map((m, i) => ({ ...m, consecutive: `V6${token.slice(0,5)}${i+1}`, code: `TESTONLY-V6-MP-${token}-${i+1}`,
      internalCode: `MP-TEST-V6-${token}-${String(i+1).padStart(3,'0')}`, name: `TEST_ONLY V6 materia ${i+1} ${token}` })),
    formulaCode: `F-EXT-TESTONLY-V6-${token}`, ptiCode: `TEST_ONLY_V6_PTI_${token}`, color: c.color,
    bomCode:`TEST_ONLY_V6_BOM_${token}`, loomCode:`TEST_ONLY_V6_LOOM_${token}`, route:c.route, measurements:c.measurements };
}
function scenarioFor(c,r,refs) {
  return {namespace:c.namespace,executionKey:c.executionKey,materialIds:r.materials.map(m=>Number(m.id)),
    formulaId:Number(r.formulas[0].id),formulaCode:c.formulaCode,ptiProductId:Number(r.pti_products[0].id),ptiCode:c.ptiCode,
    bomId:Number(r.production_boms[0].id),bomItemId:Number(r.production_bom_items[0].id),bomCode:c.bomCode,
    loomId:Number(r.looms[0].id),loomCode:c.loomCode,extruderId:refs.extruderId,subareaId:refs.subareaId,unitId:refs.unitId,measurements:c.measurements};
}
function assertTransition(before, after, inserted) {
  check(inserted && Object.keys(inserted).length === Object.keys(DELTAS).length && Object.keys(inserted).every(t => Object.hasOwn(DELTAS,t)), 'invalid insert set.');
  for (const [kind, version] of [['historicalV2',2],['operationalV3',3]]) {
    v3.assertCompleteSnapshot(before?.[kind], 'before '+kind, version);
    v3.assertCompleteSnapshot(after?.[kind], 'after '+kind, version);
    for (const contract of MASTER_DATA_TABLES) {
      const table = contract.table, a = before[kind].tables.find(t=>t.table===table), b = after[kind].tables.find(t=>t.table===table);
      const rows = inserted[table] || [], count = DELTAS[table] || 0;
      check(Array.isArray(rows) && rows.length===count && rows.every(r=>Number.isSafeInteger(Number(r.id)) && Number(r.id)>0) && new Set(rows.map(r=>Number(r.id))).size===count, 'invalid rows '+table);
      const cols = kind==='historicalV2' ? a.protectedColumns : (contract.immutableCols || contract.protectedColumns);
      const expected = rows.map(r=>v3.hashTableProjection(r,cols)).sort();
      const actual = v3.subtractMultiset(b.rowHashes,a.rowHashes,`${kind}.${table}`);
      check(v3.canonicalJson(actual)===v3.canonicalJson(expected) && b.rowCount===a.rowCount+count && (count!==0 || a.sha256===b.sha256), 'unexpected change '+kind+'.'+table);
    }
  }
}
function assertDocument(doc, parent, instanceId) {
  check(doc?.format==='traceflow-extruder-fixture-extension' && doc.version===6 && doc.status==='SEALED' && v3.verifyExtensionSeal(doc) &&
    doc.parentFileSha256===parent.fileSha256 && doc.target?.instanceId===instanceId && Object.entries(TARGET_IDENTITY).every(([k,v])=>doc.target[k]===v) &&
    doc.guards?.before===60 && doc.guards?.after===60 && doc.transaction?.insertOnly===true && doc.transaction?.existingRowsChanged===false, 'invalid seal.');
  check(v3.canonicalJson(doc.before)===v3.canonicalJson(parent.document.after), 'parent snapshot differs.');
  check(['familyId','unitId','subareaId'].every(k=>Number(doc.references?.[k])>0 && Number(doc.references[k])===Number(parent.document.references?.[k])) &&
    Number.isSafeInteger(Number(doc.references?.extruderId)) && Number(doc.references.extruderId)>0, 'reference identity differs from parent.');
  check(v3.canonicalJson(doc.catalog)===v3.canonicalJson(buildCatalog(doc.catalog.executionKey)), 'catalog differs.');
  assertTransition(doc.before,doc.after,doc.inserted);
  check(v3.canonicalJson(doc.scenario)===v3.canonicalJson(scenarioFor(doc.catalog,doc.inserted,doc.references)), 'scenario binding differs.');
  const r=doc.inserted, f=r.formulas[0], p=r.pti_products[0], m=r.extrusoras_formulas[0];
  const bom=r.production_boms[0], item=r.production_bom_items[0], loom=r.looms[0];
  check(doc.references.extruderCode==='EXT-05' && doc.references.machineNumber===5 && doc.references.ptiDestination==='TELARES_ROLLO' &&
    p.telares_subarea_code===doc.references.ptiDestination && Number(m.extruder_id)===Number(doc.references.extruderId) &&
    Array.isArray(f.allowed_extruders) && f.allowed_extruders.length===1 && Number(f.allowed_extruders[0])===Number(doc.references.extruderId) &&
    bom.code===doc.catalog.bomCode && bom.is_active===true && bom.is_provisional===false && Number(bom.subarea_id)===Number(doc.references.subareaId) &&
    Number(item.bom_id)===Number(bom.id) && Number(item.pti_product_id)===Number(p.id) && loom.code===doc.catalog.loomCode &&
    Number(loom.current_bom_id)===Number(bom.id) && Number(loom.subarea_id)===Number(doc.references.subareaId) && loom.is_active===true &&
    v3.canonicalJson(bom.default_route)===v3.canonicalJson(doc.catalog.route) &&
    v3.canonicalJson(loom.supported_pti_types)===v3.canonicalJson([Number(p.id)]) &&
    v3.canonicalJson(loom.supported_bom_ids)===v3.canonicalJson([Number(bom.id)]) &&
    Number(m.formula_id)===Number(f.id) && m.is_allowed===true && Number(p.formula_id)===Number(f.id) &&
    Number(p.extrusion_machine_id)===Number(doc.references.extruderId) && f.code===doc.catalog.formulaCode && p.code===doc.catalog.ptiCode &&
    Number(f.batch_size_kg)===500 && Number(f.expected_yield_pieces)===500 && Number(f.expected_yield_kg)===500 &&
    Number(p.unit_weight_kg)===1 && Number(p.empty_spool_weight_kg)===0.1 && p.unit_weight_includes_spool_tare===true &&
    r.materials.every((x,i)=>Number(r.formula_ingredients[i].material_id)===Number(x.id) && Number(r.formula_ingredients[i].formula_id)===Number(f.id) &&
      Number(r.formula_ingredients[i].quantity)===doc.catalog.materials[i].quantity && Number(r.formula_ingredients[i].percentage)===doc.catalog.materials[i].percentage &&
      x.internal_code===doc.catalog.materials[i].internalCode && r.material_codes[i].code===doc.catalog.materials[i].code &&
      Number(x.material_code_id)===Number(r.material_codes[i].id)), 'invalid fixture links.');
  return true;
}
function readV6({localDataDir=process.env.LOCALAPPDATA,expectedInstanceId}={}) {
  const parent=v5.readV5({localDataDir,expectedInstanceId});
  const file=path.join(localDataDir,'TraceFlow','qa-industrial',FILE), stat=fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink(), 'invalid file.');
  const bytes=fs.readFileSync(file), document=JSON.parse(bytes); assertDocument(document,parent,expectedInstanceId);
  return {document,parent,file,fileSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
}
module.exports={FILE,DELTAS,check,buildCatalog,scenarioFor,assertTransition,assertDocument,readV6};
