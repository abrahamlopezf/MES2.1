'use strict';

const TABLE_OID = "to_regclass('public.users')";
const CREATED_BY_MARKER = 'traceflow:migration:20261205130000-reconcile-user-password-change-metadata';
const COLUMNS = Object.freeze({
  password_change_count: {
    type: 'integer',
    notNull: true,
    default: '0',
    addSql: 'INTEGER NOT NULL DEFAULT 0',
  },
  last_password_change_at: {
    type: 'timestamp with time zone',
    notNull: false,
    default: null,
    addSql: 'TIMESTAMPTZ NULL',
  },
});

async function queryRows(sequelize, sql, transaction) {
  const [rows] = await sequelize.query(sql, { transaction });
  return rows;
}

async function readSnapshot(sequelize, transaction) {
  const [table] = await queryRows(sequelize, `
    SELECT c.relkind AS kind
      FROM pg_class c
     WHERE c.oid = ${TABLE_OID}
  `, transaction);

  if (!table) return null;

  const columns = await queryRows(sequelize, `
    SELECT a.attname AS name,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS "notNull",
           pg_get_expr(d.adbin, d.adrelid) AS "default",
           col_description(c.oid, a.attnum) AS comment
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.oid = ${TABLE_OID}
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND a.attname IN ('password_change_count', 'last_password_change_at')
     ORDER BY a.attname
  `, transaction);

  return { kind: table.kind, columns };
}

function validateSnapshot(snapshot) {
  if (!snapshot) return ['public.users no existe'];
  if (!['r', 'p'].includes(snapshot.kind)) return ['public.users no es una tabla ordinaria o particionada'];

  const byName = new Map(snapshot.columns.map((column) => [column.name, column]));
  return Object.entries(COLUMNS).flatMap(([name, expected]) => {
    const actual = byName.get(name);
    if (!actual) return [];
    const mismatches = [];
    if (actual.type !== expected.type) mismatches.push(`tipo ${actual.type}, esperado ${expected.type}`);
    if (actual.notNull !== expected.notNull) mismatches.push(`notNull ${actual.notNull}, esperado ${expected.notNull}`);
    if (actual.default !== expected.default) mismatches.push(`default ${actual.default}, esperado ${expected.default}`);
    return mismatches.length ? [`${name}: ${mismatches.join('; ')}`] : [];
  });
}

async function assertNoRecordedValues(sequelize, name, transaction) {
  const valueCheck = name === 'password_change_count'
    ? 'password_change_count <> 0'
    : 'last_password_change_at IS NOT NULL';
  const [row] = await queryRows(sequelize, `
    SELECT EXISTS (SELECT 1 FROM public.users WHERE ${valueCheck}) AS has_values
  `, transaction);
  if (row?.has_values) {
    throw new Error(`Rollback detenido: public.users.${name} contiene datos de autenticación y la migración no los eliminará.`);
  }
}

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      const before = await readSnapshot(sequelize, transaction);
      if (!before) throw new Error('Reconciliación de users detenida: no existe public.users.');

      const mismatches = validateSnapshot(before);
      if (mismatches.length) {
        throw new Error(`Reconciliación de users detenida por estructura incompatible: ${mismatches.join(' | ')}`);
      }

      const existing = new Map(before.columns.map((column) => [column.name, column]));
      for (const [name, definition] of Object.entries(COLUMNS)) {
        if (existing.has(name)) continue;
        await sequelize.query(`ALTER TABLE public.users ADD COLUMN ${name} ${definition.addSql}`, { transaction });
        await sequelize.query(`COMMENT ON COLUMN public.users.${name} IS '${CREATED_BY_MARKER}'`, { transaction });
      }

      const after = await readSnapshot(sequelize, transaction);
      const afterMismatches = validateSnapshot(after);
      if (afterMismatches.length || Object.keys(COLUMNS).some((name) => !after.columns.some((column) => column.name === name))) {
        throw new Error(`La estructura reconciliada de users no coincide con el contrato: ${afterMismatches.join(' | ') || 'faltan columnas requeridas'}`);
      }
    });
  },

  async down(queryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      const snapshot = await readSnapshot(sequelize, transaction);
      if (!snapshot) return;
      const byName = new Map(snapshot.columns.map((column) => [column.name, column]));
      const ownedColumns = Object.keys(COLUMNS).filter((name) => byName.get(name)?.comment === CREATED_BY_MARKER);

      for (const name of ownedColumns) await assertNoRecordedValues(sequelize, name, transaction);
      for (const name of ownedColumns.reverse()) {
        await sequelize.query(`ALTER TABLE public.users DROP COLUMN ${name}`, { transaction });
      }
    });
  },
};

Object.defineProperty(module.exports, '__test', {
  enumerable: false,
  value: { validateSnapshot, COLUMNS, CREATED_BY_MARKER },
});
