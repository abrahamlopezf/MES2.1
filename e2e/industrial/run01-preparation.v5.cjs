'use strict';

const { assertScenario } = require('./run01-verified-chain.v1.cjs');
function check(ok, message) {
  if (!ok) throw Object.assign(new Error('RUN-01 preparation refused: ' + message), { code: 'RUN01_PREP_REFUSED' });
}
const norm = (v) => String(v || '').trim().toUpperCase();

function assertCatalogReadback(scenario, catalog, materials, formula, pti, bom, loom) {
  check(scenario && catalog && scenario.materialIds?.length === 6, 'sealed six-material scenario required');
  check(Array.isArray(materials) && materials.length === 6 && new Set(materials.map(m => Number(m?.id))).size === 6 &&
    materials.every(m => {
      const index = scenario.materialIds.map(Number).indexOf(Number(m?.id));
      return index >= 0 && m.is_active === true && m.internal_code === catalog.materials[index].internalCode;
    }), 'material identities differ from the sealed catalog');
  check(Number(formula?.id) === Number(scenario.formulaId) && formula.code === scenario.formulaCode &&
    formula.is_active === true && Number(formula.batch_size_kg) === 500 &&
    Number(pti?.id) === Number(scenario.ptiProductId) && pti.code === scenario.ptiCode && pti.is_active === true &&
    Number(pti.formula_id) === Number(formula.id) && norm(pti.color) === 'AZUL' &&
    Number(bom?.id) === Number(scenario.bomId) && bom.code === scenario.bomCode && bom.is_active === true &&
    Number(loom?.id) === Number(scenario.loomId) && loom.code === scenario.loomCode && loom.is_active === true,
  'formula, PTI, BOM or loom readback differs from the seal');
  return true;
}
module.exports = { assertCatalogReadback };
