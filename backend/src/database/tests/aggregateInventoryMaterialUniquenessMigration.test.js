'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261206130000-enforce-aggregate-inventory-material-uniqueness');

const ownedComment = 'traceflow:20261206130000:aggregate-inventory-material-unique';
const validIndex = (overrides = {}) => ({
  name: 'traceflow_inventories_material_id_unique',
  is_unique: true,
  is_valid: true,
  is_ready: true,
  total_columns: 1,
  key_columns: 1,
  is_full_index: true,
  no_expressions: true,
  first_column: 'material_id',
  comment: null,
  ...overrides,
});

function createQueryInterface({ indexes = [], duplicates = [], materialId = { type: 'INTEGER', allowNull: false } } = {}) {
  const state = { indexes: indexes.map((index) => ({ ...index })), duplicates, added: [], removed: [], comments: [] };
  const queryInterface = {
    state,
    describeTable: async () => ({ material_id: materialId }),
    addIndex: async (table, fields, options) => {
      state.added.push({ table, fields, options });
      state.indexes.push(validIndex({ name: options.name }));
    },
    removeIndex: async (table, name) => {
      state.removed.push({ table, name });
      state.indexes = state.indexes.filter((index) => index.name !== name);
    },
    sequelize: {
      transaction: async (callback) => callback({ id: 'aggregate-unique-test' }),
      query: async (sql) => {
        if (sql.includes('FROM pg_index index_meta')) return [state.indexes, {}];
        if (sql.includes('GROUP BY material_id')) return [state.duplicates, {}];
        if (sql.includes('COMMENT ON INDEX')) {
          state.comments.push(sql);
          const target = state.indexes.find((index) => index.name === 'traceflow_inventories_material_id_unique');
          if (target) target.comment = ownedComment;
          return [[], {}];
        }
        throw new Error(`Consulta inesperada: ${sql.slice(0, 80)}`);
      },
    },
  };
  return queryInterface;
}

test('crea un índice único por material cuando los saldos actuales no están duplicados', async () => {
  const queryInterface = createQueryInterface();

  await migration.up(queryInterface);

  assert.equal(queryInterface.state.added.length, 1);
  assert.deepEqual(queryInterface.state.added[0].fields, ['material_id']);
  assert.equal(queryInterface.state.added[0].options.unique, true);
  assert.equal(queryInterface.state.comments.length, 1);
});

test('es idempotente cuando ya existe un índice único válido por material', async () => {
  const queryInterface = createQueryInterface({ indexes: [validIndex({ name: 'existing_inventory_material_unique' })] });

  await migration.up(queryInterface);

  assert.equal(queryInterface.state.added.length, 0);
});

test('aborta antes del DDL si existen varios saldos para un material', async () => {
  const queryInterface = createQueryInterface({ duplicates: [{ material_id: 15, copies: 2 }] });

  await assert.rejects(() => migration.up(queryInterface), /saldos agregados duplicados/);

  assert.equal(queryInterface.state.added.length, 0);
});

test('aborta si material_id no satisface el contrato del modelo', async () => {
  const queryInterface = createQueryInterface({ materialId: { type: 'INTEGER', allowNull: true } });

  await assert.rejects(() => migration.up(queryInterface), /INTEGER NOT NULL/);

  assert.equal(queryInterface.state.added.length, 0);
});

test('el rollback elimina solamente el índice marcado como propiedad de esta migración', async () => {
  const queryInterface = createQueryInterface({ indexes: [validIndex({ comment: ownedComment })] });

  await migration.down(queryInterface);

  assert.deepEqual(queryInterface.state.removed, [{ table: 'inventories', name: 'traceflow_inventories_material_id_unique' }]);
});

test('el rollback conserva índices únicos preexistentes sin marcador de propiedad', async () => {
  const queryInterface = createQueryInterface({ indexes: [validIndex()] });

  await migration.down(queryInterface);

  assert.equal(queryInterface.state.removed.length, 0);
});
