'use strict';

const TABLE = 'inventories';
const LEGACY_COLUMNS = Object.freeze([
  { name: 'qr_code_uuid', type: 'uuid' },
  { name: 'qr_code_value', type: 'character varying(100)' },
  { name: 'unit_id', type: 'integer' },
  { name: 'location', type: 'character varying(100)' },
]);

async function readTable(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT c.oid
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = '${TABLE}' AND c.relkind IN ('r', 'p')
  `, { transaction });
  if (rows.length !== 1) {
    throw new Error('inventories no existe como tabla física; no se modificó el esquema.');
  }
  return rows[0];
}

async function readColumns(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT a.attname AS name,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = '${TABLE}'
       AND a.attnum > 0 AND NOT a.attisdropped
  `, { transaction });
  return rows;
}

function validateColumns(columns) {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const incompatible = LEGACY_COLUMNS.flatMap((expected) => {
    const actual = byName.get(expected.name);
    return actual && actual.type !== expected.type
      ? [`${expected.name}: esperado ${expected.type}, encontrado ${actual.type}`]
      : [];
  });
  if (incompatible.length) {
    throw new Error(`inventories tiene columnas heredadas incompatibles: ${incompatible.join('; ')}. No se modificó el esquema.`);
  }
  return byName;
}

async function up(queryInterface) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    await readTable(queryInterface, transaction);
    const columns = validateColumns(await readColumns(queryInterface, transaction));
    const legacyNotNull = LEGACY_COLUMNS.filter((column) => columns.get(column.name)?.not_null);

    for (const column of legacyNotNull) {
      await queryInterface.sequelize.query(
        `ALTER TABLE public.inventories ALTER COLUMN "${column.name}" DROP NOT NULL`,
        { transaction },
      );
    }
  });
}

async function down(queryInterface) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    await readTable(queryInterface, transaction);
    const columns = validateColumns(await readColumns(queryInterface, transaction));
    const nullableLegacy = LEGACY_COLUMNS.filter((column) => {
      const actual = columns.get(column.name);
      return actual && !actual.not_null;
    });
    if (!nullableLegacy.length) return;

    const nullCounts = nullableLegacy
      .map((column) => `count(*) FILTER (WHERE "${column.name}" IS NULL)::integer AS "${column.name}"`)
      .join(', ');
    const [rows] = await queryInterface.sequelize.query(
      `SELECT ${nullCounts} FROM public.inventories`,
      { transaction },
    );
    const populatedWithNull = nullableLegacy.flatMap((column) => {
      const count = Number(rows[0]?.[column.name] || 0);
      return count ? [`${column.name}=${count}`] : [];
    });
    if (populatedWithNull.length) {
      throw new Error(`Rollback detenido: inventories contiene valores nulos en columnas heredadas (${populatedWithNull.join(', ')}); no se alteró el esquema.`);
    }

    for (const column of nullableLegacy) {
      await queryInterface.sequelize.query(
        `ALTER TABLE public.inventories ALTER COLUMN "${column.name}" SET NOT NULL`,
        { transaction },
      );
    }
  });
}

module.exports = { up, down };
