'use strict';

const CREATED_BY_MARKER = 'traceflow:migration:20261205150000-reconcile-extrusion-preparation-indexes';
const REQUIRED_INDEXES = Object.freeze([
  { table: 'process_formulas', name: 'process_formulas_status', column: 'status' },
  { table: 'process_formulas', name: 'process_formulas_is_active', column: 'is_active' },
  { table: 'process_formula_items', name: 'process_formula_items_material_role', column: 'material_role' },
]);

function normalizeIndexDefinition(definition) {
  return String(definition).replace(/^CREATE INDEX \S+ ON /, 'CREATE INDEX <name> ON ');
}

function expectedDefinition(index) {
  return `CREATE INDEX <name> ON public.${index.table} USING btree (${index.column})`;
}

async function readTableColumns(sequelize, transaction) {
  const [rows] = await sequelize.query(`
    SELECT c.relname AS table_name,
           c.relkind AS relation_kind,
           a.attname AS column_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute a ON a.attrelid = c.oid
       AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname = 'public'
       AND c.relname IN ('process_formulas', 'process_formula_items')
     ORDER BY c.relname, a.attnum
  `, { transaction });
  return rows;
}

async function readIndexes(sequelize, transaction) {
  const [rows] = await sequelize.query(`
    SELECT table_row.relname AS table_name,
           index_row.relname AS name,
           pg_get_indexdef(index_row.oid) AS definition,
           index_row.relkind AS relation_kind,
           index_row.relkind AS kind,
           ix.indisunique AS is_unique,
           ix.indisprimary AS is_primary,
           ix.indisvalid AS is_valid,
           ix.indisready AS is_ready,
           obj_description(index_row.oid, 'pg_class') AS comment
      FROM pg_index ix
      JOIN pg_class table_row ON table_row.oid = ix.indrelid
      JOIN pg_class index_row ON index_row.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = table_row.relnamespace
     WHERE n.nspname = 'public'
       AND table_row.relname IN ('process_formulas', 'process_formula_items')
     ORDER BY table_row.relname, index_row.relname
  `, { transaction });
  return rows;
}

function validateTables(rows) {
  const tables = new Map();
  for (const row of rows) {
    if (row.relation_kind !== 'r') {
      throw new Error(`Reconciliación de índices detenida: public.${row.table_name} no es una tabla ordinaria.`);
    }
    if (!tables.has(row.table_name)) tables.set(row.table_name, new Set());
    if (row.column_name) tables.get(row.table_name).add(row.column_name);
  }

  for (const index of REQUIRED_INDEXES) {
    if (!tables.has(index.table) || !tables.get(index.table).has(index.column)) {
      throw new Error(`Reconciliación de índices detenida: falta public.${index.table}.${index.column}.`);
    }
  }
}

function planIndexes(existingIndexes) {
  const planned = [];
  for (const expected of REQUIRED_INDEXES) {
    const named = existingIndexes.find((index) => index.name === expected.name);
    if (named) {
      const compatible = normalizeIndexDefinition(named.definition) === expectedDefinition(expected) &&
        named.relation_kind === 'i' && !named.is_unique && !named.is_primary && named.is_valid && named.is_ready;
      if (!compatible) {
        throw new Error(`Reconciliación de índices detenida: public.${expected.name} existe con una definición incompatible.`);
      }
      continue;
    }

    const equivalent = existingIndexes.some((index) => index.table_name === expected.table &&
      normalizeIndexDefinition(index.definition) === expectedDefinition(expected) &&
      index.relation_kind === 'i' && !index.is_unique && !index.is_primary && index.is_valid && index.is_ready);
    if (!equivalent) planned.push(expected);
  }
  return planned;
}

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      validateTables(await readTableColumns(sequelize, transaction));
      const indexes = await readIndexes(sequelize, transaction);
      const planned = planIndexes(indexes);

      for (const index of planned) {
        await sequelize.query(
          `CREATE INDEX ${index.name} ON public.${index.table} USING btree (${index.column})`,
          { transaction },
        );
        await sequelize.query(
          `COMMENT ON INDEX public.${index.name} IS '${CREATED_BY_MARKER}'`,
          { transaction },
        );
      }

      const after = await readIndexes(sequelize, transaction);
      const remaining = planIndexes(after);
      if (remaining.length > 0) {
        throw new Error(`Reconciliación incompleta: faltan índices ${remaining.map((index) => index.name).join(', ')}.`);
      }
    });
  },

  async down(queryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      const indexes = await readIndexes(sequelize, transaction);
      for (const index of REQUIRED_INDEXES) {
        const current = indexes.find((candidate) => candidate.name === index.name);
        if (!current || current.comment !== CREATED_BY_MARKER) continue;

        const compatible = current.table_name === index.table &&
          normalizeIndexDefinition(current.definition) === expectedDefinition(index) &&
          current.relation_kind === 'i' && !current.is_unique && !current.is_primary &&
          current.is_valid && current.is_ready;
        if (!compatible) {
          throw new Error(`Rollback de índices detenido: public.${index.name} ya no coincide con el objeto creado por esta migración.`);
        }
        await sequelize.query(`DROP INDEX public.${index.name} RESTRICT`, { transaction });
      }
    });
  },
};

Object.defineProperty(module.exports, '__test', {
  enumerable: false,
  value: { CREATED_BY_MARKER, REQUIRED_INDEXES, expectedDefinition, normalizeIndexDefinition, planIndexes, validateTables },
});
