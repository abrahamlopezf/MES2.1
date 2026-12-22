'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../src/database/migrations/20261219130000-create-master-data-initialization-ledger');

const expectedColumns = [
  ['master_data_initialization_batches', 'source_sha256', 'character', 64],
  ['master_data_initialization_batches', 'target_database', 'text', null],
  ['master_data_initialization_batches', 'target_instance_id', 'uuid', null],
  ['master_data_initialization_batches', 'source_profile', 'text', null],
  ['master_data_initialization_batches', 'table_row_counts', 'jsonb', null],
  ['master_data_initialization_batches', 'status', 'text', null],
  ['master_data_initialization_batches', 'started_at', 'timestamp with time zone', null],
  ['master_data_initialization_batches', 'completed_at', 'timestamp with time zone', null],
  ['master_data_initialization_mappings', 'source_sha256', 'character', 64],
  ['master_data_initialization_mappings', 'source_table', 'text', null],
  ['master_data_initialization_mappings', 'source_key', 'text', null],
  ['master_data_initialization_mappings', 'target_id', 'bigint', null],
];

function makeQueryInterface({ hasBatches = false, columns = expectedColumns } = {}) {
  const calls = [];
  const sequelize = {
    async transaction(callback) {
      return callback({ tx: true });
    },
    async query(sql, options) {
      calls.push({ sql, options });
      if (sql.includes('information_schema.columns')) {
        return [columns.map(([table_name, column_name, data_type, character_maximum_length]) => ({
          table_name, column_name, data_type, character_maximum_length,
        })), {}];
      }
      if (sql.includes('SELECT EXISTS')) return [[{ has_batches: hasBatches }], {}];
      return [[], {}];
    },
  };
  return { sequelize, calls };
}

test('ledger creates only empty constrained tables in a transaction and validates compatible schema', async () => {
  const queryInterface = makeQueryInterface();
  await migration.up(queryInterface);

  assert.equal(queryInterface.calls.length, 2);
  assert.ok(queryInterface.calls.every(({ options }) => options.transaction.tx));
  assert.match(queryInterface.calls[0].sql, /CREATE TABLE IF NOT EXISTS public\.master_data_initialization_batches/);
  assert.match(queryInterface.calls[0].sql, /CREATE TABLE IF NOT EXISTS public\.master_data_initialization_mappings/);
  assert.match(queryInterface.calls[0].sql, /source_profile IN \('local', 'uat'\)/);
  assert.match(queryInterface.calls[0].sql, /status IN \('IN_PROGRESS', 'COMPLETE'\)/);
  assert.doesNotMatch(queryInterface.calls[0].sql, /(?:^|;)\s*(?:INSERT|UPDATE|DELETE|TRUNCATE|GRANT|CREATE ROLE)\b/im);
});

test('ledger refuses an existing incompatible table contract', async () => {
  const queryInterface = makeQueryInterface({ columns: expectedColumns.filter((column) => column[1] !== 'source_key') });
  await assert.rejects(migration.up(queryInterface), /schema mismatch: master_data_initialization_mappings.source_key/);
  assert.equal(queryInterface.calls.length, 2);
  assert.ok(queryInterface.calls.every(({ options }) => options.transaction.tx));
});

test('ledger rollback refuses to erase evidence and drops empty tables only', async () => {
  const withEvidence = makeQueryInterface({ hasBatches: true });
  await assert.rejects(migration.down(withEvidence), /Safe rollback refused/);
  assert.equal(withEvidence.calls.length, 1);

  const empty = makeQueryInterface();
  await migration.down(empty);
  assert.equal(empty.calls.length, 3);
  assert.match(empty.calls[1].sql, /DROP TABLE IF EXISTS public\.master_data_initialization_mappings/);
  assert.match(empty.calls[2].sql, /DROP TABLE IF EXISTS public\.master_data_initialization_batches/);
  assert.ok(empty.calls.every(({ options }) => options.transaction.tx));
});
