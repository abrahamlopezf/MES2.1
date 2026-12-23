'use strict';

const TABLE_OID = "to_regclass('public.rankings')";
const CREATED_BY_MARKER = 'traceflow:migration:20261205120000-reconcile-rankings-table';
const MATERIALS_RANKING_FK = 'FOREIGN KEY (ranking_id) REFERENCES rankings(id) ON UPDATE CASCADE ON DELETE SET NULL';
const REQUIRED_COLUMNS = [
  { name: 'id', type: 'integer', notNull: true, default: "nextval('rankings_id_seq'::regclass)", collation: null },
  { name: 'name', type: 'character varying(255)', notNull: true, default: null, collation: 'pg_catalog."default"' },
  { name: 'nomenclature', type: 'character varying(10)', notNull: true, default: null, collation: 'pg_catalog."default"' },
  { name: 'description', type: 'character varying(255)', notNull: false, default: null, collation: 'pg_catalog."default"' },
  { name: 'is_active', type: 'boolean', notNull: false, default: 'true', collation: null },
  { name: 'created_at', type: 'timestamp with time zone', notNull: true, default: null, collation: null },
  { name: 'updated_at', type: 'timestamp with time zone', notNull: true, default: null, collation: null },
];
const REQUIRED_UNIQUE_DEFINITIONS = new Set(['UNIQUE (name)', 'UNIQUE (nomenclature)']);
const REQUIRED_INDEX_DEFINITIONS = new Set([
  'CREATE UNIQUE INDEX <name> ON public.rankings USING btree (id)',
  'CREATE UNIQUE INDEX <name> ON public.rankings USING btree (name)',
  'CREATE UNIQUE INDEX <name> ON public.rankings USING btree (nomenclature)',
]);

async function queryRows(sequelize, sql, transaction) {
  const [rows] = await sequelize.query(sql, { transaction });
  return rows;
}

async function readSnapshot(sequelize, transaction) {
  const [table] = await queryRows(sequelize, `
    SELECT c.oid::text AS oid,
           c.relkind AS kind,
           c.relpersistence AS persistence,
           c.relrowsecurity AS row_security,
           c.relforcerowsecurity AS force_row_security,
           EXISTS (
             SELECT 1
               FROM pg_inherits inheritance
              WHERE inheritance.inhrelid = c.oid
                 OR inheritance.inhparent = c.oid
           ) AS inherited,
           obj_description(c.oid, 'pg_class') AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'rankings'
  `, transaction);

  if (!table) return null;

  const columns = await queryRows(sequelize, `
    SELECT a.attname AS name,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS "notNull",
           pg_get_expr(d.adbin, d.adrelid) AS "default",
           CASE
             WHEN a.attcollation = 0 THEN NULL
             ELSE format('%I.%I', collation_namespace.nspname, collation_row.collname)
           END AS "collation",
           a.attidentity AS identity,
           a.attgenerated AS generated
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      LEFT JOIN pg_collation collation_row ON collation_row.oid = a.attcollation
      LEFT JOIN pg_namespace collation_namespace ON collation_namespace.oid = collation_row.collnamespace
     WHERE c.oid = ${TABLE_OID}
       AND a.attnum > 0
       AND NOT a.attisdropped
     ORDER BY a.attnum
  `, transaction);

  const constraints = await queryRows(sequelize, `
    SELECT contype AS type,
           pg_get_constraintdef(oid, true) AS definition,
           convalidated AS validated
      FROM pg_constraint
     WHERE conrelid = ${TABLE_OID}
     ORDER BY contype, definition
  `, transaction);

  const indexes = await queryRows(sequelize, `
    SELECT i.indisprimary AS primary,
           i.indisunique AS unique,
           i.indisvalid AS valid,
           i.indisready AS ready,
           pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i
     WHERE i.indrelid = ${TABLE_OID}
     ORDER BY i.indisprimary DESC, i.indexrelid
  `, transaction);

  const sequences = await queryRows(sequelize, `
    SELECT seq.relname AS name,
           format_type(s.seqtypid, NULL) AS type,
           s.seqstart AS start,
           s.seqincrement AS increment,
           s.seqmin AS min,
           s.seqmax AS max,
           s.seqcache AS cache,
           s.seqcycle AS cycle,
           dep.refobjid = ${TABLE_OID} AND dep.refobjsubid = id_column.attnum AS owned_by_id
      FROM pg_class seq
      JOIN pg_namespace n ON n.oid = seq.relnamespace
      JOIN pg_sequence s ON s.seqrelid = seq.oid
      LEFT JOIN pg_depend dep ON dep.objid = seq.oid AND dep.deptype IN ('a', 'i')
      LEFT JOIN pg_attribute id_column ON id_column.attrelid = ${TABLE_OID} AND id_column.attname = 'id'
     WHERE n.nspname = 'public'
       AND (seq.relname = 'rankings_id_seq' OR dep.refobjid = ${TABLE_OID})
     ORDER BY seq.relname
  `, transaction);

  const triggers = await queryRows(sequelize, `
    SELECT t.tgname AS name,
           t.tgenabled AS enabled,
           pg_get_triggerdef(t.oid, true) AS definition
      FROM pg_trigger t
     WHERE t.tgrelid = ${TABLE_OID}
       AND NOT t.tgisinternal
     ORDER BY t.tgname
  `, transaction);

  const rules = await queryRows(sequelize, `
    SELECT rulename AS name,
           pg_get_ruledef(oid, true) AS definition
      FROM pg_rewrite
     WHERE ev_class = ${TABLE_OID}
       AND rulename <> '_RETURN'
     ORDER BY rulename
  `, transaction);

  const incomingForeignKeys = await queryRows(sequelize, `
    SELECT source.relname AS source_table,
           constraint_row.conname AS name,
           pg_get_constraintdef(constraint_row.oid, true) AS definition,
           constraint_row.convalidated AS validated
      FROM pg_constraint constraint_row
      JOIN pg_class source ON source.oid = constraint_row.conrelid
     WHERE constraint_row.confrelid = ${TABLE_OID}
       AND constraint_row.contype = 'f'
     ORDER BY source.relname, constraint_row.conname
  `, transaction);

  return { ...table, columns, constraints, indexes, sequences, triggers, rules, incomingForeignKeys };
}

function normalizeIndexDefinition(definition) {
  return definition.replace(/^CREATE (UNIQUE )?INDEX \S+ ON /, (_, unique = '') => `CREATE ${unique}INDEX <name> ON `);
}

function validateSnapshot(snapshot) {
  const mismatches = [];
  if (snapshot.kind !== 'r' || snapshot.persistence !== 'p' || snapshot.row_security ||
      snapshot.force_row_security || snapshot.inherited) {
    mismatches.push({
      object: 'relation',
      expected: { kind: 'r', persistence: 'p', row_security: false, force_row_security: false, inherited: false },
      actual: {
        kind: snapshot.kind,
        persistence: snapshot.persistence,
        row_security: snapshot.row_security,
        force_row_security: snapshot.force_row_security,
        inherited: snapshot.inherited,
      },
    });
  }

  const expectedColumns = REQUIRED_COLUMNS.map((column) => ({
    name: column.name,
    type: column.type,
    notNull: column.notNull,
    default: column.default,
    collation: column.collation,
    identity: '',
    generated: '',
  }));
  const actualColumns = snapshot.columns.map((column) => ({
    name: column.name,
    type: column.type,
    notNull: column.notNull,
    default: column.default,
    collation: column.collation,
    identity: column.identity,
    generated: column.generated,
  }));

  if (JSON.stringify(actualColumns) !== JSON.stringify(expectedColumns)) {
    mismatches.push({ object: 'columns', expected: expectedColumns, actual: actualColumns });
  }

  const primaryKeys = snapshot.constraints.filter((constraint) => constraint.type === 'p');
  if (primaryKeys.length !== 1 || primaryKeys[0]?.definition !== 'PRIMARY KEY (id)' || !primaryKeys[0]?.validated) {
    mismatches.push({ object: 'primary_key', expected: 'one validated PRIMARY KEY (id)', actual: primaryKeys });
  }

  const uniqueDefinitions = new Set(snapshot.constraints
    .filter((constraint) => constraint.type === 'u')
    .map((constraint) => constraint.definition));
  if (uniqueDefinitions.size !== REQUIRED_UNIQUE_DEFINITIONS.size ||
      [...REQUIRED_UNIQUE_DEFINITIONS].some((definition) => !uniqueDefinitions.has(definition)) ||
      snapshot.constraints.some((constraint) => constraint.type === 'u' && !constraint.validated)) {
    mismatches.push({
      object: 'unique_constraints',
      expected: [...REQUIRED_UNIQUE_DEFINITIONS],
      actual: [...uniqueDefinitions],
    });
  }

  const checkConstraints = snapshot.constraints.filter((constraint) => constraint.type === 'c');
  if (checkConstraints.length) {
    mismatches.push({ object: 'check_constraints', expected: [], actual: checkConstraints });
  }

  const expectedNotNullConstraints = REQUIRED_COLUMNS
    .filter((column) => column.notNull)
    .map((column) => `NOT NULL ${column.name}`)
    .sort();
  const actualNotNullConstraints = snapshot.constraints
    .filter((constraint) => constraint.type === 'n')
    .map((constraint) => constraint.definition)
    .sort();
  if (JSON.stringify(actualNotNullConstraints) !== JSON.stringify(expectedNotNullConstraints)) {
    mismatches.push({
      object: 'not_null_constraints',
      expected: expectedNotNullConstraints,
      actual: actualNotNullConstraints,
    });
  }

  const unsupportedConstraints = snapshot.constraints.filter((constraint) => !['p', 'u', 'c', 'n'].includes(constraint.type));
  if (unsupportedConstraints.length) {
    mismatches.push({ object: 'unsupported_constraints', expected: [], actual: unsupportedConstraints });
  }

  const indexDefinitions = snapshot.indexes.map((index) => ({
    ...index,
    normalizedDefinition: normalizeIndexDefinition(index.definition),
  }));
  const distinctIndexDefinitions = new Set(indexDefinitions.map((index) => index.normalizedDefinition));
  const primaryIndexes = indexDefinitions.filter((index) => index.primary);
  if (distinctIndexDefinitions.size !== REQUIRED_INDEX_DEFINITIONS.size ||
      [...REQUIRED_INDEX_DEFINITIONS].some((definition) => !distinctIndexDefinitions.has(definition)) ||
      primaryIndexes.length !== 1 ||
      indexDefinitions.some((index) => !index.valid || !index.ready || !index.unique)) {
    mismatches.push({
      object: 'indexes',
      expected: [...REQUIRED_INDEX_DEFINITIONS],
      actual: indexDefinitions.map(({ normalizedDefinition, primary, unique, valid, ready }) => ({ normalizedDefinition, primary, unique, valid, ready })),
    });
  }

  const expectedSequence = {
    name: 'rankings_id_seq', type: 'integer', start: '1', increment: '1',
    min: '1', max: '2147483647', cache: '1', cycle: false, owned_by_id: true,
  };
  if (snapshot.sequences.length !== 1 ||
      Object.entries(expectedSequence).some(([key, value]) => snapshot.sequences[0]?.[key] !== value)) {
    mismatches.push({ object: 'sequence', expected: expectedSequence, actual: snapshot.sequences });
  }

  const foreignKeyDefinitions = new Set(snapshot.incomingForeignKeys
    .map((foreignKey) => `${foreignKey.source_table}|${foreignKey.definition}`));
  if (!foreignKeyDefinitions.has(`materials|${MATERIALS_RANKING_FK}`) ||
      foreignKeyDefinitions.size !== 1 ||
      snapshot.incomingForeignKeys.some((foreignKey) => !foreignKey.validated)) {
    mismatches.push({
      object: 'materials_foreign_key',
      expected: `materials|${MATERIALS_RANKING_FK}`,
      actual: [...foreignKeyDefinitions],
    });
  }

  const unknownTriggers = snapshot.triggers.filter((trigger) => {
    const definition = trigger.definition.toLowerCase();
    const expectedDelete = trigger.name === 'trg_qa_no_delete_rankings' &&
      definition.includes('before delete on rankings for each row') &&
      definition.includes('execute function tf_qa_protect_master_data()');
    const expectedTruncate = trigger.name === 'trg_qa_no_truncate_rankings' &&
      definition.includes('before truncate on rankings for each statement') &&
      definition.includes('execute function tf_qa_protect_master_data()');
    return !trigger.enabled || (!expectedDelete && !expectedTruncate);
  });
  const triggerNames = new Set(snapshot.triggers.map((trigger) => trigger.name));
  if (unknownTriggers.length ||
      (triggerNames.has('trg_qa_no_delete_rankings') !== triggerNames.has('trg_qa_no_truncate_rankings'))) {
    mismatches.push({
      object: 'triggers',
      expected: 'none or the enabled QA DELETE/TRUNCATE master-data pair',
      actual: snapshot.triggers,
    });
  }

  if (snapshot.rules.length) {
    mismatches.push({ object: 'rules', expected: [], actual: snapshot.rules });
  }

  return mismatches;
}

function summarizeRedundantConstraints(snapshot) {
  const counts = new Map();
  for (const constraint of snapshot.constraints) {
    if (constraint.type !== 'u') continue;
    counts.set(constraint.definition, (counts.get(constraint.definition) || 0) + 1);
  }
  const redundantUniqueConstraints = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([definition, count]) => ({ definition, copies: count }));
  const redundantForeignKeys = snapshot.incomingForeignKeys.length > 1
    ? snapshot.incomingForeignKeys.length - 1
    : 0;
  return { redundantUniqueConstraints, redundantForeignKeys };
}

async function assertMaterialsCanReferenceRankings(sequelize, transaction) {
  const materialColumns = await queryRows(sequelize, `
    SELECT format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS "notNull"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'materials'
       AND a.attname = 'ranking_id'
       AND a.attnum > 0
       AND NOT a.attisdropped
  `, transaction);
  if (materialColumns.length !== 1 || materialColumns[0].type !== 'integer' || materialColumns[0].notNull) {
    throw new Error('No se puede crear rankings: public.materials.ranking_id debe existir como integer nullable.');
  }

  const [orphanSummary] = await queryRows(sequelize, `
    SELECT count(*)::integer AS count
      FROM public.materials
     WHERE ranking_id IS NOT NULL
  `, transaction);
  if (Number(orphanSummary.count) > 0) {
    throw new Error(`No se puede crear rankings: materials contiene ${orphanSummary.count} referencias sin catálogo de destino; no se modificaron filas.`);
  }
}

function assertCompatible(snapshot, context) {
  const mismatches = validateSnapshot(snapshot);
  if (mismatches.length) {
    throw new Error(`${context}: public.rankings tiene diferencias incompatibles: ${JSON.stringify(mismatches)}`);
  }
  return summarizeRedundantConstraints(snapshot);
}

module.exports = {
  up: async (queryInterface) => {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      const current = await readSnapshot(sequelize, transaction);
      if (current) {
        const redundant = assertCompatible(current, 'Migración cancelada');
        if (redundant.redundantUniqueConstraints.length || redundant.redundantForeignKeys) {
          console.warn('[rankings migration] Se conserva la tabla existente y sus restricciones equivalentes redundantes.');
        }
        return;
      }

      await assertMaterialsCanReferenceRankings(sequelize, transaction);
      await sequelize.query(`
        CREATE TABLE public.rankings (
          id SERIAL NOT NULL,
          name character varying(255) NOT NULL,
          nomenclature character varying(10) NOT NULL,
          description character varying(255),
          is_active boolean DEFAULT true,
          created_at timestamp with time zone NOT NULL,
          updated_at timestamp with time zone NOT NULL,
          CONSTRAINT rankings_pkey PRIMARY KEY (id),
          CONSTRAINT rankings_name_key UNIQUE (name),
          CONSTRAINT rankings_nomenclature_key UNIQUE (nomenclature)
        )
      `, { transaction });
      await sequelize.query(`
        ALTER TABLE public.materials
          ADD CONSTRAINT materials_ranking_id_fkey
          FOREIGN KEY (ranking_id)
          REFERENCES public.rankings(id)
          ON UPDATE CASCADE
          ON DELETE SET NULL
      `, { transaction });
      await sequelize.query(`COMMENT ON TABLE public.rankings IS '${CREATED_BY_MARKER}'`, { transaction });

      const created = await readSnapshot(sequelize, transaction);
      assertCompatible(created, 'La estructura creada no coincide con el contrato validado');
    });
  },

  down: async (queryInterface) => {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      const current = await readSnapshot(sequelize, transaction);
      if (!current) return;

      if (current.comment !== CREATED_BY_MARKER) {
        throw new Error('Rollback de rankings detenido: la tabla no conserva el marcador de propiedad de esta migración.');
      }

      assertCompatible(current, 'Rollback de rankings detenido');
      const [rowCount] = await queryRows(sequelize, 'SELECT count(*)::integer AS count FROM public.rankings', transaction);
      if (Number(rowCount.count) > 0) {
        throw new Error(`Rollback de rankings detenido: la tabla contiene ${rowCount.count} filas y se conservará íntegra.`);
      }

      const [materialsForeignKey] = current.incomingForeignKeys;
      if (current.incomingForeignKeys.length !== 1 ||
          materialsForeignKey.source_table !== 'materials' ||
          materialsForeignKey.name !== 'materials_ranking_id_fkey' ||
          materialsForeignKey.definition !== MATERIALS_RANKING_FK) {
        throw new Error('Rollback de rankings detenido: las dependencias no coinciden con las creadas por esta migración.');
      }

      await sequelize.query('ALTER TABLE public.materials DROP CONSTRAINT materials_ranking_id_fkey', { transaction });
      await sequelize.query('DROP TABLE public.rankings RESTRICT', { transaction });
    });
  },
};

Object.defineProperty(module.exports, '__test', {
  enumerable: false,
  value: { validateSnapshot, normalizeIndexDefinition, summarizeRedundantConstraints },
});
