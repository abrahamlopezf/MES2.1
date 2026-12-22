'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { assertCatalogReadback } = require('./run01-preparation.v5.cjs');
const { buildCatalog } = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');

function fixture() {
  const catalog = buildCatalog('00000000-0000-4000-8000-000000000001');
  const scenario = { materialIds: [1,2,3,4,5,6], formulaId: 7, formulaCode: catalog.formulaCode,
    ptiProductId: 8, ptiCode: catalog.ptiCode, bomId: 9, bomCode: catalog.bomCode, loomId: 10, loomCode: catalog.loomCode };
  const materials = catalog.materials.map((m, i) => ({ id: i + 1, internal_code: m.internalCode, is_active: true }));
  const formula = { id: 7, code: catalog.formulaCode, is_active: true, batch_size_kg: 500 };
  const pti = { id: 8, code: catalog.ptiCode, is_active: true, formula_id: 7, color: 'AZUL' };
  const bom = { id: 9, code: catalog.bomCode, is_active: true };
  const loom = { id: 10, code: catalog.loomCode, is_active: true };
  return [scenario, catalog, materials, formula, pti, bom, loom];
}
test('accepts exact sealed identities', () => assert.equal(assertCatalogReadback(...fixture()), true));
test('rejects duplicated or missing material', () => {
  const f = fixture(); f[2][1] = f[2][0];
  assert.throws(() => assertCatalogReadback(...f), /material identities/);
});
test('rejects PTI linked to another formula', () => {
  const f = fixture(); f[4].formula_id = 42;
  assert.throws(() => assertCatalogReadback(...f), /formula, PTI/);
});
test('rejects a disabled loom', () => {
  const f = fixture(); f[6].is_active = false;
  assert.throws(() => assertCatalogReadback(...f), /formula, PTI/);
});
test('reads the area reference with the extrusion actor that carries qr.read', () => {
  const source = fs.readFileSync(path.join(__dirname, 'run01-preparation.v5.spec.cjs'), 'utf8');
  assert.match(source, /h\.apiGet\(processPage,\s*'\/api\/areas'\)/);
  assert.match(source, /'SUPERVISOR_EXTRUSION',\s*'EXTRUSION',\s*\['extrusion\.formulas\.manage','qr\.read'\]/);
});
