'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261205120000-reconcile-rankings-table');

const expectedColumns = [
  { name: 'id', type: 'integer', notNull: true, default: "nextval('rankings_id_seq'::regclass)", collation: null, identity: '', generated: '' },
  { name: 'name', type: 'character varying(255)', notNull: true, default: null, collation: 'pg_catalog."default"', identity: '', generated: '' },
  { name: 'nomenclature', type: 'character varying(10)', notNull: true, default: null, collation: 'pg_catalog."default"', identity: '', generated: '' },
  { name: 'description', type: 'character varying(255)', notNull: false, default: null, collation: 'pg_catalog."default"', identity: '', generated: '' },
  { name: 'is_active', type: 'boolean', notNull: false, default: 'true', collation: null, identity: '', generated: '' },
  { name: 'created_at', type: 'timestamp with time zone', notNull: true, default: null, collation: null, identity: '', generated: '' },
  { name: 'updated_at', type: 'timestamp with time zone', notNull: true, default: null, collation: null, identity: '', generated: '' },
];

function compatibleSnapshot() {
  return {
    oid: '12345',
    comment: null,
    kind: 'r',
    persistence: 'p',
    row_security: false,
    force_row_security: false,
    inherited: false,
    columns: expectedColumns.map((column) => ({ ...column })),
    constraints: [
      { type: 'p', definition: 'PRIMARY KEY (id)', validated: true },
      { type: 'u', definition: 'UNIQUE (name)', validated: true },
      { type: 'u', definition: 'UNIQUE (nomenclature)', validated: true },
      { type: 'n', definition: 'NOT NULL id', validated: true },
      { type: 'n', definition: 'NOT NULL name', validated: true },
      { type: 'n', definition: 'NOT NULL nomenclature', validated: true },
      { type: 'n', definition: 'NOT NULL created_at', validated: true },
      { type: 'n', definition: 'NOT NULL updated_at', validated: true },
    ],
    indexes: [
      { primary: true, unique: true, valid: true, ready: true, definition: 'CREATE UNIQUE INDEX rankings_pkey ON public.rankings USING btree (id)' },
      { primary: false, unique: true, valid: true, ready: true, definition: 'CREATE UNIQUE INDEX rankings_name_key ON public.rankings USING btree (name)' },
      { primary: false, unique: true, valid: true, ready: true, definition: 'CREATE UNIQUE INDEX rankings_nomenclature_key ON public.rankings USING btree (nomenclature)' },
    ],
    sequences: [{
      name: 'rankings_id_seq', type: 'integer', start: '1', increment: '1', min: '1',
      max: '2147483647', cache: '1', cycle: false, owned_by_id: true,
    }],
    triggers: [],
    rules: [],
    incomingForeignKeys: [{
      source_table: 'materials',
      name: 'materials_ranking_id_fkey',
      definition: 'FOREIGN KEY (ranking_id) REFERENCES rankings(id) ON UPDATE CASCADE ON DELETE SET NULL',
      validated: true,
    }],
  };
}

function queryInterfaceFor(snapshot, rowCount = 0) {
  const statements = [];
  const sequelize = {
    transaction: async (callback) => callback({ id: 'qa02-test-transaction' }),
    query: async (sql) => {
      statements.push(sql);
      if (sql.includes("c.relname = 'rankings'")) {
        return [[{
          oid: snapshot.oid,
          comment: snapshot.comment,
          kind: snapshot.kind,
          persistence: snapshot.persistence,
          row_security: snapshot.row_security,
          force_row_security: snapshot.force_row_security,
          inherited: snapshot.inherited,
        }], {}];
      }
      if (sql.includes('SELECT a.attname AS name')) return [snapshot.columns, {}];
      if (sql.includes('FROM pg_constraint') && !sql.includes('JOIN pg_class source')) return [snapshot.constraints, {}];
      if (sql.includes('FROM pg_index')) return [snapshot.indexes, {}];
      if (sql.includes('FROM pg_class seq')) return [snapshot.sequences, {}];
      if (sql.includes('FROM pg_trigger')) return [snapshot.triggers, {}];
      if (sql.includes('FROM pg_rewrite')) return [snapshot.rules, {}];
      if (sql.includes('JOIN pg_class source')) return [snapshot.incomingForeignKeys, {}];
      if (sql.includes('SELECT count(*)::integer AS count FROM public.rankings')) {
        return [[{ count: rowCount }], {}];
      }
      throw new Error(`Consulta no prevista en la prueba: ${sql.slice(0, 60)}`);
    },
  };
  return { sequelize, statements };
}

test('valida el contrato confirmado de rankings', () => {
  assert.deepEqual(migration.__test.validateSnapshot(compatibleSnapshot()), []);
});

test('acepta solo redundancias semánticamente idénticas y las cuantifica', () => {
  const snapshot = compatibleSnapshot();
  snapshot.constraints.push(
    { type: 'u', definition: 'UNIQUE (name)', validated: true },
    { type: 'u', definition: 'UNIQUE (nomenclature)', validated: true },
  );
  snapshot.incomingForeignKeys.push({ ...snapshot.incomingForeignKeys[0], name: 'materials_ranking_id_fkey1' });

  const summary = migration.__test.summarizeRedundantConstraints(snapshot);
  assert.deepEqual(summary, {
    redundantUniqueConstraints: [
      { definition: 'UNIQUE (name)', copies: 2 },
      { definition: 'UNIQUE (nomenclature)', copies: 2 },
    ],
    redundantForeignKeys: 1,
  });
});

test('rechaza una estructura incompatible antes de ejecutar DDL', async () => {
  const snapshot = compatibleSnapshot();
  snapshot.columns[1].type = 'character varying(80)';
  snapshot.constraints.push({ type: 'c', definition: 'CHECK ((name <> \'\'))', validated: true });
  const queryInterface = queryInterfaceFor(snapshot);

  await assert.rejects(() => migration.up(queryInterface), /tiene diferencias incompatibles/);
  assert.equal(queryInterface.statements.some((sql) => /^(\s*)(CREATE|ALTER|COMMENT)\b/i.test(sql)), false);
});

test('rechaza relkind, RLS o herencia incompatibles antes de ejecutar DDL', async () => {
  const snapshot = compatibleSnapshot();
  snapshot.kind = 'p';
  snapshot.row_security = true;
  snapshot.inherited = true;
  const queryInterface = queryInterfaceFor(snapshot);

  await assert.rejects(() => migration.up(queryInterface), /tiene diferencias incompatibles/);
  assert.equal(queryInterface.statements.some((sql) => /^(\s*)(CREATE|ALTER|COMMENT)\b/i.test(sql)), false);
});

test('rechaza constraints salientes, reglas y collations no esperadas', () => {
  const snapshot = compatibleSnapshot();
  snapshot.constraints.push({ type: 'f', definition: 'FOREIGN KEY (other_id) REFERENCES other_table(id)', validated: true });
  snapshot.rules.push({ name: 'unexpected_rule', definition: 'CREATE RULE unexpected_rule AS ON UPDATE TO rankings DO ALSO NOTHING' });
  snapshot.columns[1].collation = 'public.unexpected_collation';

  const mismatches = migration.__test.validateSnapshot(snapshot);
  assert.deepEqual(mismatches.map((mismatch) => mismatch.object), ['columns', 'unsupported_constraints', 'rules']);
});

test('el rollback de una tabla preexistente no elimina ni altera el objeto', async () => {
  const snapshot = compatibleSnapshot();
  const queryInterface = queryInterfaceFor(snapshot);

  await assert.rejects(() => migration.down(queryInterface), /no conserva el marcador de propiedad/);
  assert.equal(queryInterface.statements.some((sql) => /^(\s*)(DROP|ALTER)\b/i.test(sql)), false);
});

test('el rollback se detiene si una tabla propia ya contiene filas', async () => {
  const snapshot = compatibleSnapshot();
  snapshot.comment = 'traceflow:migration:20261205120000-reconcile-rankings-table';
  const queryInterface = queryInterfaceFor(snapshot, 1);

  await assert.rejects(() => migration.down(queryInterface), /contiene 1 filas/);
  assert.equal(queryInterface.statements.some((sql) => /^(\s*)(DROP|ALTER)\b/i.test(sql)), false);
});
