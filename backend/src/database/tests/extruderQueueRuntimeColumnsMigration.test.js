'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const migration = require('../migrations/20261214090000-reconcile-extruder-queue-runtime-columns');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const TARGET_ENV = {
  APP_ENV: 'test',
  DB_TEST_PROFILE: 'industrial-disposable',
  DB_TEST_NAME: 'sistema_enterprise_qa_industrial_disposable',
  DB_TEST_HOST: '127.0.0.1',
  DB_TEST_PORT: '5432',
  DB_TEST_USER: 'traceflow_test_disposable_app',
  DB_TEST_INSTANCE_ID: INSTANCE_ID,
};

async function withTargetEnvironment(run) {
  const prior = Object.fromEntries(Object.keys(TARGET_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, TARGET_ENV);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function queryInterfaceFixture(initialColumns = {}) {
  const columns = structuredClone(initialColumns);
  const calls = [];
  const state = { commits: 0, rollbacks: 0, fkChecks: 0 };
  const transaction = {
    async commit() { state.commits += 1; },
    async rollback() { state.rollbacks += 1; },
  };
  const identity = {
    database: 'sistema_enterprise_qa_industrial_disposable',
    role: 'traceflow_test_disposable_migrator',
    schema: 'public',
    host: '127.0.0.1',
    port: 5432,
    owner: 'traceflow_test_disposable_migrator',
    profile_marker: 'traceflow-qa-industrial-disposable-v1',
    instance_marker: INSTANCE_ID,
    consumption_orders_present: true,
    guard_count: 60,
    enabled_guard_count: 60,
  };

  const queryInterface = {
    sequelize: {
      async transaction() { return transaction; },
      async query(sql) {
        calls.push({ kind: 'query', sql });
        if (sql.includes('SELECT current_database()')) return [[identity]];
        if (sql.includes('SELECT EXISTS')) {
          state.fkChecks += 1;
          return [[state.fkChecks === 1
            ? { valid: false, has_foreign_key: false }
            : { valid: true }]];
        }
        return [[]];
      },
    },
    async describeTable(table) {
      calls.push({ kind: 'describe', table });
      assert.equal(table, 'extruder_queues');
      return structuredClone(columns);
    },
    async addColumn(table, name, definition) {
      calls.push({ kind: 'addColumn', table, name, definition });
      columns[name] = {
        type: String(definition.type),
        allowNull: definition.allowNull,
        defaultValue: definition.defaultValue ?? null,
      };
    },
    async addConstraint(table, definition) {
      calls.push({ kind: 'addConstraint', table, definition });
    },
  };

  return { queryInterface, calls, state };
}

test('adds only the four exact queue columns transactionally and preserves the FK contract', async () => {
  await withTargetEnvironment(async () => {
    const fixture = queryInterfaceFixture();
    await migration.up(fixture.queryInterface, { INTEGER: 'INTEGER', BOOLEAN: 'BOOLEAN' });

    const additions = fixture.calls.filter((call) => call.kind === 'addColumn');
    assert.deepEqual(additions.map(({ table, name }) => [table, name]), [
      ['extruder_queues', 'consumption_order_id'],
      ['extruder_queues', 'priority'],
      ['extruder_queues', 'is_silo_kit'],
      ['extruder_queues', 'output_pti_product_id'],
    ]);
    assert.equal(additions[0].definition.type, 'INTEGER');
    assert.equal(additions[0].definition.allowNull, true);
    assert.equal(additions[1].definition.defaultValue, 1);
    assert.equal(additions[1].definition.allowNull, false);
    assert.equal(additions[2].definition.defaultValue, false);
    assert.equal(additions[2].definition.allowNull, false);
    assert.equal(additions[3].definition.type, 'INTEGER');
    assert.equal(additions[3].definition.allowNull, true);
    const fk = fixture.calls.find((call) => call.kind === 'addConstraint');
    assert.equal(fk.table, 'extruder_queues');
    assert.deepEqual(fk.definition.fields, ['consumption_order_id']);
    assert.equal(fk.definition.onUpdate, 'CASCADE');
    assert.equal(fk.definition.onDelete, 'SET NULL');
    assert.equal(fixture.state.commits, 1);
    assert.equal(fixture.state.rollbacks, 0);
    assert.equal(fixture.calls.some((call) => call.kind === 'update' || call.kind === 'delete'), false);
  });
});

test('rolls back on an array type mismatch rather than accepting a prefix match', async () => {
  await withTargetEnvironment(async () => {
    const fixture = queryInterfaceFixture({
      consumption_order_id: { type: 'INTEGER[]', allowNull: true, defaultValue: null },
      priority: { type: 'INTEGER', allowNull: false, defaultValue: 1 },
      is_silo_kit: { type: 'BOOLEAN', allowNull: false, defaultValue: false },
      output_pti_product_id: { type: 'INTEGER', allowNull: true, defaultValue: null },
    });

    await assert.rejects(
      migration.up(fixture.queryInterface, { INTEGER: 'INTEGER', BOOLEAN: 'BOOLEAN' }),
      /existing consumption_order_id column does not match the authorized INTEGER nullability contract/,
    );
    assert.equal(fixture.state.commits, 0);
    assert.equal(fixture.state.rollbacks, 1);
    assert.equal(fixture.calls.some((call) => call.kind === 'addColumn' || call.kind === 'addConstraint'), false);
  });
});

test('migration down is forward-only and refuses to drop operational columns', async () => {
  await assert.rejects(migration.down(), /forward-only schema repair/);
});
