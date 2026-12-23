'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v8 = require('./industrial-run12-fixture-extension.v8.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const { insertFixture, references } = require('./prepare-run12-fixture-extension.v8.cjs');
const { getClientFormulaKind, isClientFormulaAllowedOnMachine } = require('../../modules/extrusion/services/formulaMachinePolicy');
const key = 'C82BF86F-C3CF-4A0C-BDDE-B005D766B71C';
function sourceV6() {
  const catalogMaterials = [250, 75, 60, 50, 40, 25].map((quantity, i) => ({
    internalCode: `V6-MATERIAL-${i + 1}`, quantity, percentage: quantity / 5
  }));
  return { fileSha256: 'a'.repeat(64), document: {
    version: 6, references: { familyId: 1, unitId: 2, subareaId: 3, extruderId: 5, extruderCode: 'EXT-05',
      machineNumber: 5, ptiDestination: 'TELARES_ROLLO' },
    catalog: { formulaCode: 'F-EXT-TESTONLY-V6-SOURCE', color: 'AZUL',
      materials: catalogMaterials, route: ['RUTA-TEST'], measurements: { provenance: 'TEST_ONLY_SYNTHETIC' } },
    inserted: { formulas: [{ id: 400, batch_size_kg: 500, expected_yield_kg: 500, expected_yield_pieces: 500,
      cost_index: 1, allowed_extruders: [5], restricted_extruders: [], extruder_assignment_mode: 'FIXED' }],
    materials: catalogMaterials.map((m, i) => ({ id: 100 + i })),
    formula_ingredients: catalogMaterials.map((m, i) => ({ id: 200 + i, material_id: 100 + i,
      formula_id: 400, quantity: m.quantity, percentage: m.percentage, unit: 'KG' })),
    pti_products: [{ id: 500, unit_weight_kg: 1, empty_spool_weight_kg: 0.1,
      unit_weight_includes_spool_tare: true, tape_type: 'TEST_ONLY_TAPE', denier: 100,
      tape_count: 100, tape_count_tolerance: 1, tape_width_mm: 1, transformed_cost_index: 1 }] }
  } };
}
test('V8 catalog pins exact V6 materials and six ingredient identities and amounts', () => {
  const parent = sourceV6(), a = v8.buildCatalog(key, parent), b = v8.buildCatalog(key, parent);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), [...v8.CATALOG_KEYS].sort());
  assert.deepEqual(Object.keys(a.materials[0]).sort(), [...v8.MATERIAL_KEYS].sort());
  assert.throws(() => v8.assertCatalogShape({ ...a, unsealedField: true }));
  assert.throws(() => v8.assertCatalogShape({ ...a, materials: [{ ...a.materials[0], unsealedField: true }, ...a.materials.slice(1)] }));
  assert.match(a.formulaCode, /^F-EXT-CUSTOM-/);
  assert.equal(getClientFormulaKind({ code: a.formulaCode, extruder_assignment_mode: 'FIXED' }), 'FIXED');
  assert.equal(isClientFormulaAllowedOnMachine({ code: a.formulaCode, extruder_assignment_mode: 'FIXED',
    allowed_extruders: [5] }, { id: 5, code: 'EXT-05', machine_number: 5, is_active: true,
    status: 'ACTIVE', is_dynamic_member: false }), true);
  assert.equal(isClientFormulaAllowedOnMachine({ code: a.formulaCode, extruder_assignment_mode: 'FIXED',
    allowed_extruders: [5] }, { id: 1, code: 'EXT-01', machine_number: 1, is_active: true,
    status: 'ACTIVE', is_dynamic_member: false }), false);
  assert.equal(a.sourceV6Sha256, parent.fileSha256);
  assert.deepEqual(a.materials.map(m => [m.materialId, m.sourceIngredientId, m.quantity, m.percentage, m.unit]),
    [[100,200,250,50,'KG'],[101,201,75,15,'KG'],[102,202,60,12,'KG'],
      [103,203,50,10,'KG'],[104,204,40,8,'KG'],[105,205,25,5,'KG']]);
  assert.equal(a.materials.reduce((sum, row) => sum + row.quantity, 0), 500);
});
test('V8 RUN-12 plan binds the custom formula/PTI while retaining V6 WIP material IDs', () => {
  const source = sourceV6(), c = v8.buildCatalog(key, source);
  const inserted = { formulas: [{ id: 600 }], formula_ingredients: Array(6).fill({}),
    extrusoras_formulas: [{}], pti_products: [{ id: 700 }], production_boms: [{ id: 800 }], looms: [{ id: 900 }] };
  const scenario = v8.scenarioFor(c, inserted, source.document.references);
  const doc = v3.sealExtension({ version: 8, status: 'SEALED', catalog: c, references: source.document.references,
    inserted, scenario: { ...scenario, executionKey: key, sourceV6Sha256: source.fileSha256 } });
  const operationKey = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
  const plan = v8.resolveRun12Plan({ document: doc }, operationKey);
  assert.equal(plan.source.formulaId, 600);
  assert.match(plan.source.formulaCode, /^F-EXT-CUSTOM-/);
  assert.equal(plan.source.ptiProductId, 700);
  assert.equal(plan.bomId, 800);
  assert.equal(plan.loomId, 900);
  assert.equal(plan.subareaId, 3);
  assert.deepEqual(plan.references.materialIds, [100,101,102,103,104,105]);
  assert.equal(plan.fixtureNamespace, 'TEST_ONLY:TF-RUN-12-BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB');
  assert.notEqual(plan.fixtureNamespace, c.namespace);
  const run13 = v8.resolveRunPlan({ document: doc }, 'RUN-13', 'FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF');
  assert.equal(run13.source.formulaId, plan.source.formulaId);
  assert.equal(run13.fixtureNamespace, 'TEST_ONLY:TF-RUN-13-FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF');
  assert.deepEqual(run13.references.materialIds, plan.references.materialIds);
});
test('refuses wrong run key and invisible formula prefix', () => {
  const parent = sourceV6(), c = v8.buildCatalog(key, parent);
  assert.throws(() => v8.buildCatalog('invalid', parent));
  assert.match(c.formulaCode, /^F-EXT-CUSTOM-/);
  assert.throws(() => v8.check(false, 'missing parity'));
});
test('insert planner issues only allowlisted parameterized inserts and preserves exact V6 recipe links', async () => {
  const source = sourceV6(), catalog = v8.buildCatalog(key, source), calls = [];
  const client = { query: async (sql, args) => {
    calls.push({ sql, args });
    return { rowCount: 1, rows: [{ id: calls.length, formula_id: args[0], material_id: args[1],
      quantity: sql.includes('formula_ingredients') ? args[3] : args[2],
      percentage: sql.includes('formula_ingredients') ? args[4] : args[3],
      unit: sql.includes('formula_ingredients') ? args[5] : args[4] }] };
  } };
  const inserted = await insertFixture(client, catalog, { extruderId: 5, machineNumber: 5,
    subareaId: 3, ptiDestination: 'TELARES_ROLLO' }, source);
  assert.deepEqual(Object.keys(inserted).sort(), Object.keys(v8.DELTAS).sort());
  for (const [table, count] of Object.entries(v8.DELTAS)) assert.equal(inserted[table].length, count);
  assert.ok(calls.every(({ sql }) => /^\s*INSERT INTO public\./.test(sql) && !/\b(UPDATE|DELETE|TRUNCATE)\b/i.test(sql)));
  for (let i = 0; i < catalog.materials.length; i++) {
    const row = inserted.formula_ingredients[i];
    assert.equal(Number(row.material_id), catalog.materials[i].materialId);
    assert.equal(Number(row.quantity), catalog.materials[i].quantity);
    assert.equal(Number(row.percentage), catalog.materials[i].percentage);
  }
});
test('V8 references fail closed unless exact active EXT05, V6 source and required master references match', async () => {
  const source = sourceV6(), catalog = v8.buildCatalog(key, source);
  const parent = { fileSha256: source.fileSha256, document: { references: source.document.references,
    inserted: source.document.inserted } };
  const client = { query: async sql => {
    if (sql.includes('FROM public.extruders')) return { rowCount: 1, rows: [{ id: 5, code: 'EXT-05', machine_number: 5,
      is_active: true, status: 'ACTIVE', telares_subarea_code: 'TELARES_ROLLO' }] };
    if (sql.includes('FROM public.material_families')) return { rowCount: 1, rows: [{ id: 1, is_active: true }] };
    if (sql.includes('FROM public.material_units')) return { rowCount: 1, rows: [{ id: 2, code: 'KG', is_active: true }] };
    if (sql.includes('FROM public.subareas')) return { rowCount: 1, rows: [{ id: 3, nomenclature: 'TR', is_active: true }] };
    if (sql.includes('FROM public.extruder_queues')) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM public.extruders WHERE id=')) return { rowCount: 1, rows: [{ id: 5, code: 'EXT-05',
      machine_number: 5, is_active: true, status: 'ACTIVE', telares_subarea_code: 'TELARES_ROLLO' }] };
    return { rowCount: 0, rows: [] };
  } };
  const result = await references(client, parent, catalog);
  assert.equal(result.extruderCode, 'EXT-05');
  await assert.rejects(references({ query: async sql => sql.includes('FROM public.extruders')
    ? { rowCount: 1, rows: [{ id: 6, code: 'EXT-06', machine_number: 6, is_active: true, status: 'ACTIVE', telares_subarea_code: 'TELARES_ROLLO' }] }
    : client.query(sql) }, parent, catalog), { code: 'RUN12_V8_BLOCKED' });
});
