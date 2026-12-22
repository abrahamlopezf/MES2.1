'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../migrations/20261205150000-reconcile-extrusion-preparation-indexes');

const { CREATED_BY_MARKER, REQUIRED_INDEXES } = migration.__test;

function tableRows() {
  return [
    ...['id', 'code', 'status', 'is_active'].map((column_name) => ({ table_name: 'process_formulas', relation_kind: 'r', column_name })),
    ...['id', 'formula_id', 'material_id', 'material_role'].map((column_name) => ({ table_name: 'process_formula_items', relation_kind: 'r', column_name })),
  ];
}

function indexRow(index, overrides = {}) {
  return {
    table_name: index.table,
    name: index.name,
    definition: `CREATE INDEX ${index.name} ON public.${index.table} USING btree (${index.column})`,
    relation_kind: 'i',
    is_unique: false,
    is_primary: false,
    is_valid: true,
    is_ready: true,
    comment: null,
    ...overrides,
  };
}

function queryInterface({ tables = tableRows(), indexes = [] } = {}) {
  const statements = [];
  let currentIndexes = indexes.map((index) => ({ ...index }));
  const sequelize = {
    transaction: async (callback) => callback({ id: 'qa02-index-test' }),
    query: async (sql) => {
      statements.push(sql);
      if (sql.includes('FROM pg_class c') && sql.includes('LEFT JOIN pg_attribute a')) return [tables, {}];
      if (sql.includes('FROM pg_index ix')) return [currentIndexes, {}];
      const create = sql.match(/^CREATE INDEX (\S+) ON public\.(\S+) USING btree \((\S+)\)$/);
      if (create) {
        currentIndexes.push(indexRow({ name: create[1], table: create[2], column: create[3] }));
        return [[], {}];
      }
      const comment = sql.match(/^COMMENT ON INDEX public\.(\S+) IS '([^']+)'$/);
      if (comment) {
        currentIndexes = currentIndexes.map((index) => index.name === comment[1] ? { ...index, comment: comment[2] } : index);
        return [[], {}];
      }
      const drop = sql.match(/^DROP INDEX public\.(\S+) RESTRICT$/);
      if (drop) {
        currentIndexes = currentIndexes.filter((index) => index.name !== drop[1]);
        return [[], {}];
      }
      throw new Error(`Consulta no prevista: ${sql}`);
    },
  };
  return { sequelize, statements, get indexes() { return currentIndexes; } };
}

test('restores only the three explicitly versioned missing indexes', async () => {
  const qi = queryInterface();
  await migration.up(qi);

  assert.equal(qi.statements.filter((sql) => sql.startsWith('CREATE INDEX ')).length, 3);
  assert.deepEqual(qi.indexes.map((index) => index.comment), Array(3).fill(CREATED_BY_MARKER));
  assert.deepEqual(qi.indexes.map(({ name }) => name).sort(), REQUIRED_INDEXES.map(({ name }) => name).sort());
});

test('keeps semantically equivalent indexes with an existing alternate name', async () => {
  const existing = REQUIRED_INDEXES.map((index) => indexRow({ ...index, name: `existing_${index.name}` }));
  const qi = queryInterface({ indexes: existing });
  await migration.up(qi);

  assert.equal(qi.statements.some((sql) => sql.startsWith('CREATE INDEX ')), false);
  assert.equal(qi.indexes.length, 3);
});

test('rejects an incompatible index that reuses a required name before DDL', async () => {
  const qi = queryInterface({ indexes: [indexRow(REQUIRED_INDEXES[0], { definition: 'CREATE UNIQUE INDEX process_formulas_status ON public.process_formulas USING btree (status)' })] });

  await assert.rejects(() => migration.up(qi), /definición incompatible/);
  assert.equal(qi.statements.some((sql) => sql.startsWith('CREATE INDEX ')), false);
});

test('rollback removes only indexes marked as created by this migration', async () => {
  const owned = indexRow(REQUIRED_INDEXES[0], { comment: CREATED_BY_MARKER });
  const preexisting = indexRow(REQUIRED_INDEXES[1]);
  const qi = queryInterface({ indexes: [owned, preexisting] });
  await migration.down(qi);

  assert.deepEqual(qi.indexes.map(({ name }) => name), [preexisting.name]);
  assert.equal(qi.statements.filter((sql) => sql.startsWith('DROP INDEX ')).length, 1);
});

test('rollback preserves marked indexes whose definitions no longer match', async () => {
  const changed = indexRow(REQUIRED_INDEXES[0], {
    comment: CREATED_BY_MARKER,
    definition: 'CREATE INDEX process_formulas_status ON public.process_formulas USING btree (is_active)',
  });
  const qi = queryInterface({ indexes: [changed] });

  await assert.rejects(() => migration.down(qi), /Rollback de índices detenido/);
  assert.equal(qi.statements.some((sql) => sql.startsWith('DROP INDEX ')), false);
});

test('rejects missing tables or columns before creating indexes', async () => {
  const qi = queryInterface({ tables: tableRows().filter((row) => row.column_name !== 'material_role') });

  await assert.rejects(() => migration.up(qi), /falta public\.process_formula_items\.material_role/);
  assert.equal(qi.statements.some((sql) => sql.startsWith('CREATE INDEX ')), false);
});
