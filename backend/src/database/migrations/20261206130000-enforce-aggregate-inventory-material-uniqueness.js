'use strict';

const TABLE = 'inventories';
const INDEX_NAME = 'traceflow_inventories_material_id_unique';
const MIGRATION_MARKER = 'traceflow:20261206130000:aggregate-inventory-material-unique';

const INDEX_CATALOG_SQL = `
  SELECT index_row.relname AS name,
         index_meta.indisunique AS is_unique,
         index_meta.indisvalid AS is_valid,
         index_meta.indisready AS is_ready,
         index_meta.indnatts AS total_columns,
         index_meta.indnkeyatts AS key_columns,
         index_meta.indpred IS NULL AS is_full_index,
         index_meta.indexprs IS NULL AS no_expressions,
         first_attribute.attname AS first_column,
         obj_description(index_row.oid, 'pg_class') AS comment
    FROM pg_index index_meta
    JOIN pg_class table_row ON table_row.oid = index_meta.indrelid
    JOIN pg_namespace schema_row ON schema_row.oid = table_row.relnamespace
    JOIN pg_class index_row ON index_row.oid = index_meta.indexrelid
    LEFT JOIN pg_attribute first_attribute
      ON first_attribute.attrelid = table_row.oid
     AND first_attribute.attnum = index_meta.indkey[0]
   WHERE schema_row.nspname = 'public'
     AND table_row.relname = '${TABLE}'
     AND index_row.relkind = 'i'
   ORDER BY index_row.relname
`;

function isUniqueMaterialIndex(index) {
  return index.is_unique === true
    && index.is_valid === true
    && index.is_ready === true
    && Number(index.total_columns) === 1
    && Number(index.key_columns) === 1
    && index.is_full_index === true
    && index.no_expressions === true
    && index.first_column === 'material_id';
}

async function readIndexes(queryInterface, transaction) {
  const [indexes] = await queryInterface.sequelize.query(INDEX_CATALOG_SQL, { transaction });
  return indexes;
}

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const columns = await queryInterface.describeTable(TABLE, { transaction });
      const materialId = columns.material_id;
      if (!materialId || String(materialId.type).toLowerCase() !== 'integer' || materialId.allowNull !== false) {
        throw new Error('inventories.material_id debe existir como INTEGER NOT NULL; no se modificó el esquema.');
      }

      const indexes = await readIndexes(queryInterface, transaction);
      if (indexes.some(isUniqueMaterialIndex)) return;
      if (indexes.some((index) => index.name === INDEX_NAME)) {
        throw new Error(`El índice ${INDEX_NAME} existe con una definición incompatible; no se modificó el esquema.`);
      }

      const [duplicates] = await queryInterface.sequelize.query(`
        SELECT material_id, count(*)::int AS copies
          FROM public.inventories
         GROUP BY material_id
        HAVING count(*) > 1
         ORDER BY material_id
         LIMIT 20
      `, { transaction });
      if (duplicates.length) {
        const detail = duplicates.map(({ material_id, copies }) => `${material_id} (${copies})`).join(', ');
        throw new Error(`inventories contiene saldos agregados duplicados por material_id: ${detail}. No se modificó el esquema.`);
      }

      await queryInterface.addIndex(TABLE, ['material_id'], {
        name: INDEX_NAME,
        unique: true,
        transaction,
      });
      await queryInterface.sequelize.query(
        `COMMENT ON INDEX public."${INDEX_NAME}" IS '${MIGRATION_MARKER}'`,
        { transaction },
      );
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const indexes = await readIndexes(queryInterface, transaction);
      const index = indexes.find(({ name }) => name === INDEX_NAME);
      if (!index || index.comment !== MIGRATION_MARKER) return;
      if (!isUniqueMaterialIndex(index)) {
        throw new Error(`El índice ${INDEX_NAME} ya no coincide con el objeto creado por esta migración; se conserva.`);
      }
      await queryInterface.removeIndex(TABLE, INDEX_NAME, { transaction });
    });
  },
};
