'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const { insertFixture } = require('./prepare-run01-catalog-extension.v5.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { validateRequestedOutputColor } = require('../../modules/extrusion/services/formulaColorRules');
const key = 'a1234567-1234-4123-8123-123456789abc';

test('unique deterministic RUN-01 catalog has exact synthetic measurements and recipe', () => {
  const c = v5.buildCatalog(key);
  assert.deepEqual(c, v5.buildCatalog(key));
  assert.notEqual(c.namespace, v5.buildCatalog('b1234567-1234-4123-8123-123456789abc').namespace);
  assert.equal(c.materials.length, 6);
  assert.equal(c.materials.reduce((n, m) => n + m.quantity, 0), 500);
  assert.equal(c.materials.reduce((n, m) => n + m.percentage, 0), 100);
  assert.ok(c.materials.every((m) => m.consecutive.length <= 10 && /^[A-Z0-9-]+-\d{3}$/.test(m.internalCode)));
  assert.equal(c.color, 'AZUL');
  assert.equal(validateRequestedOutputColor({ code: c.formulaCode, name: 'TEST_ONLY RUN-01 mezcla AZUL' }, c.color), 'Azul');
  assert.equal(c.measurements.rackIngress.ptiNetMaterialTotalKg, 7.2);
  assert.equal(c.measurements.rollClose.remainingWipKg, 0.7);
  assert.equal(c.measurements.drain.pieces * 0.9, 492.3);
  assert.equal(Number((7.2 + c.measurements.drain.netWeightKg + c.measurements.drain.estimatedScrapWeightKg).toFixed(3)), 500);
  assert.equal(c.measurements.physicalEvidence, false);
  assert.throws(() => v5.buildCatalog('invalid'));
});

test('insert planner emits only allowlisted INSERT statements and exact parameter counts', async () => {
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    return { rowCount: 1, rows: [{ id: calls.length }] };
  } };
  const rows = await insertFixture(client, v5.buildCatalog(key), { familyId: 1, unitId: 2, extruderId: 3, subareaId: 4 });
  for (const [table, count] of Object.entries(v5.DELTAS)) assert.equal(rows[table].length, count);
  assert.equal(calls.length, 24);
  for (const { sql, params } of calls) {
    assert.match(sql, /^INSERT INTO public\.[a-z_]+/);
    assert.equal(Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]))), params.length);
  }
});

test('full row-hash transitions reject changes to existing records', () => {
  const inserted = Object.fromEntries(Object.entries(v5.DELTAS).map(([t, count]) => [t,
    Array.from({ length: count }, (_, i) => ({ id: i + 1 }))]));
  const make = (version, after) => {
    const tables = MASTER_DATA_TABLES.map((t) => {
      const rows = after ? inserted[t.table] || [] : [];
      const cols = version === 2 ? ['id'] : (t.immutableCols || t.protectedColumns);
      return { table: t.table, protectedColumns: cols, rowCount: rows.length, sha256: 'a'.repeat(64),
        rowHashes: rows.map((r) => v3.hashTableProjection(r, cols)).sort() };
    });
    return { fingerprintVersion: version, masterTablesEvaluated: tables.length, tables,
      totalMasterRows: tables.reduce((n, t) => n + t.rowCount, 0), globalMasterDataSha256: 'b'.repeat(64) };
  };
  const before = { historicalV2: make(2, false), operationalV3: make(3, false) };
  const after = { historicalV2: make(2, true), operationalV3: make(3, true) };
  v5.assertTransition(before, after, inserted);
  after.operationalV3.tables.find((t) => t.table === 'materials').rowHashes[0] = 'c'.repeat(64);
  assert.throws(() => v5.assertTransition(before, after, inserted), /unexpected rows changed/);
});
