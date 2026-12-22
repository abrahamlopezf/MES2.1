'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v7 = require('./industrial-run04-05-fixture-extension.v7.cjs');
const { isCustomClientFormula } = require('../../modules/extrusion/services/formulaMachinePolicy');
const { insertFixture, references } = require('./prepare-run04-05-fixture-extension.v7.cjs');
const key = 'a7c185ec-d14f-4a8d-970b-6ba15412c2d1';
const refs = { familyId: 1, unitId: 2, subareaId: 3, extruderId: 4, extruderCode: 'EXT-04', machineNumber: 4, ptiDestination: 'TELARES_ROLLO' };
test('catalog is deterministic, independent and exactly 500 kg', () => {
  const c = v7.buildCatalog(key);
  assert.deepEqual(c, v7.buildCatalog(key));
  assert.equal(c.materials.length, 6);
  assert.equal(c.materials.reduce((n, m) => n + m.quantity, 0), 500);
  assert.equal(c.materials.reduce((n, m) => n + m.percentage, 0), 100);
  assert.equal(new Set(c.materials.map(m => m.internal_code)).size, 6);
  assert.ok(isCustomClientFormula(c.formulaCode), 'formula must satisfy the existing backend client-formula selector');
  assert.ok(c.materials.every(m => m.internal_code.includes('TEST-ONLY') && m.description.includes(c.fixtureNamespace)));
  assert.deepEqual(Object.keys(v7.DELTAS).sort(), ['material_codes','materials','formulas','formula_ingredients','extrusoras_formulas','pti_products'].sort());
  assert.throws(() => v7.buildCatalog('invalid'));
});
test('only exact additive inserts with bound parameters are planned', async () => {
  const calls = [];
  const client = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 1, rows: [{ id: calls.length }] }; } };
  const rows = await insertFixture(client, v7.buildCatalog(key), refs);
  for (const [table, count] of Object.entries(v7.DELTAS)) assert.equal(rows[table].length, count);
  for (const { sql, params } of calls) {
    assert.match(sql, /^INSERT INTO public\.[a-z_]+/);
    assert.equal(Math.max(...[...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]))), params.length);
  }
  assert.ok(calls.every(c => !/production_boms|looms|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/i.test(c.sql)));
});
test('machine identity and open history fail closed', async () => {
  const parent = { document: { references: refs } }, c = v7.buildCatalog(key);
  const client = { query: async sql => {
    if (sql.includes('FROM public.extruders')) return { rowCount: 1, rows: [{ id: 4, code: 'EXT-04', machine_number: 4, is_active: true, status: 'ACTIVE', telares_subarea_code: 'TELARES_ROLLO' }] };
    if (sql.includes('FROM public.extruder_queues')) return { rowCount: 1, rows: [{ status: 'ACTIVA' }] };
    return { rowCount: 0, rows: [] };
  } };
  await assert.rejects(references(client, parent, c, 'EXT-05'), { code: 'RUN0405_V7_BLOCKED' });
  await assert.rejects(references(client, parent, c, 'EXT-04'), { code: 'EXTRUDER_V6_BLOCKED' });
});
test('V7 cannot seal against the obsolete V6 parent', () => {
  assert.throws(() => v7.assertDocument({}, { fileSha256: 'a'.repeat(64), document: { version: 6 } },
    'a7c185ec-d14f-4a8d-970b-6ba15412c2d1'), { code: 'RUN0405_V7_BLOCKED' });
});
