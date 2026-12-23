'use strict';
const v3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function check(ok, message) { if (!ok) throw Object.assign(new Error(`RUN-12/13 V6: ${message}`), { code: 'RUN12_13_V6_INVALID' }); }
function resolveMixPlan(chain, runId, executionKey = process.env.TRACEFLOW_RUN_EXECUTION_KEY) {
  const d = chain?.document, r = d?.references, c = d?.catalog, rows = d?.inserted;
  check(['RUN-12','RUN-13'].includes(runId) && UUID.test(String(executionKey || '')) && d?.version === 6 && d.status === 'SEALED' &&
    v3.verifyExtensionSeal(d) && d.guards?.before === 60 && d.guards?.after === 60 && /^[a-f0-9]{64}$/i.test(chain?.fileSha256 || '') &&
    r?.extruderCode === 'EXT-05' && r.machineNumber === 5 && r.ptiDestination === 'TELARES_ROLLO' && Number(r.extruderId) > 0 &&
    rows?.formulas?.length === 1 && rows?.pti_products?.length === 1 && rows?.materials?.length === 6 &&
    rows?.formula_ingredients?.length === 6 && rows?.extrusoras_formulas?.length === 1, 'sealed V6 identities required');
  const f = rows.formulas[0], p = rows.pti_products[0], m = rows.extrusoras_formulas[0];
  const ids = rows.materials.map(x => Number(x.id));
  check(new Set(ids).size === 6 && ids.every(x => Number.isSafeInteger(x) && x > 0) && f.code === c.formulaCode && p.code === c.ptiCode &&
    Number(f.batch_size_kg) === 500 && Number(p.formula_id) === Number(f.id) && Number(p.extrusion_machine_id) === Number(r.extruderId) &&
    p.telares_subarea_code === r.ptiDestination &&
    Number(m.extruder_id) === Number(r.extruderId) && Number(m.formula_id) === Number(f.id) && m.is_allowed === true &&
    Number(p.unit_weight_kg) === 1 && Number(p.empty_spool_weight_kg) === 0.1 && p.unit_weight_includes_spool_tare === true &&
    rows.formula_ingredients.every((x,i) => Number(x.material_id) === ids[i] && Number(x.formula_id) === Number(f.id) &&
      Number(x.quantity) === Number(c.materials[i].quantity)) && rows.formula_ingredients.reduce((s,x) => s + Number(x.quantity),0) === 500,
  'formula, PTI or ingredient links differ');
  const key = String(executionKey).toLowerCase();
  return Object.freeze({ runId, executionKey: key, catalogNamespace: c.namespace, fixtureNamespace: `TEST_ONLY:TF-${runId}-${key}`,
    extruderId: Number(r.extruderId), references: { materialIds: ids }, source: { formulaId: Number(f.id), formulaCode: f.code,
      ptiProductId: Number(p.id), ptiCode: p.code, color: c.color, batchSizeKg: 500, containerCount: 1 } });
}
function assertSealedMaterial(material, id, scenario, chain) {
  const sealed = chain?.document?.inserted?.materials?.find(x => Number(x.id) === Number(id));
  check(sealed && Number(material?.id) === Number(id) && material.is_active === true && material.internal_code === sealed.internal_code &&
    material.name === sealed.name && material.description === sealed.description && String(material.description).includes(scenario.catalogNamespace) &&
    String(material.name).includes('TEST_ONLY'), 'material differs from sealed V6');
  return sealed;
}
module.exports = { resolveMixPlan, assertSealedMaterial, check };
