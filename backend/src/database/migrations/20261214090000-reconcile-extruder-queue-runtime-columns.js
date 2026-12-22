'use strict';

const TARGET = Object.freeze({
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  runtime: 'traceflow_test_disposable_app',
  migrator: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-industrial-disposable-v1',
  profile: 'industrial-disposable',
  guardCount: 60,
});

const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function fail(message) {
  throw new Error(`QA industrial extruder queue migration refused: ${message}`);
}

function assertEnvironment(rawEnv = process.env) {
  const expected = {
    APP_ENV: 'test',
    DB_TEST_PROFILE: TARGET.profile,
    DB_TEST_NAME: TARGET.database,
    DB_TEST_HOST: TARGET.host,
    DB_TEST_PORT: String(TARGET.port),
    DB_TEST_USER: TARGET.runtime,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (String(rawEnv[key] || '').trim() !== value) fail(`environment ${key} is outside the authorized target`);
  }
  if (!UUID_PATTERN.test(String(rawEnv.DB_TEST_INSTANCE_ID || ''))) fail('the protected instance ID is missing or invalid');
}

async function assertDatabaseIdentity(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT current_database() AS database,
           current_user AS role,
           current_schema() AS schema,
           host(inet_server_addr()) AS host,
           inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS owner,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'profile') AS profile_marker,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'instance_id') AS instance_marker,
           (SELECT to_regclass('public.consumption_orders') IS NOT NULL) AS consumption_orders_present,
           (SELECT COUNT(*)::INTEGER
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND NOT t.tgisinternal
               AND t.tgname LIKE 'trg_qa_no_%') AS guard_count,
           (SELECT COUNT(*)::INTEGER
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND NOT t.tgisinternal
               AND t.tgname LIKE 'trg_qa_no_%' AND t.tgenabled IN ('O', 'A')) AS enabled_guard_count
      FROM pg_database d
     WHERE d.datname = current_database()
  `, { transaction });
  const identity = rows?.[0];
  if (!identity || identity.database !== TARGET.database || identity.role !== TARGET.migrator ||
      identity.schema !== 'public' ||
      identity.host !== TARGET.host || Number(identity.port) !== TARGET.port || identity.owner !== TARGET.migrator ||
      identity.profile_marker !== TARGET.marker || identity.instance_marker !== process.env.DB_TEST_INSTANCE_ID ||
      identity.consumption_orders_present !== true || Number(identity.guard_count) !== TARGET.guardCount ||
      Number(identity.enabled_guard_count) !== TARGET.guardCount) {
    fail('live database identity, consumption_orders relation, or 60 enabled protection guards differ');
  }
}

function normalizeDefault(value) {
  if (value == null) return null;
  return String(value).trim()
    .replace(/^\(+|\)+$/g, '')
    .replace(/::[a-z0-9_ ]+$/i, '')
    .replace(/^['"]|['"]$/g, '')
    .toLowerCase();
}

function assertColumnContract(columns, name, { type, allowNull, defaultValue }) {
  const column = columns?.[name];
  if (!column) fail(`required column ${name} was not created`);
  if (String(column.type || '').trim().toUpperCase() !== type || Boolean(column.allowNull) !== allowNull) {
    fail(`existing ${name} column does not match the authorized ${type} nullability contract`);
  }
  if (normalizeDefault(column.defaultValue) !== normalizeDefault(defaultValue)) {
    fail(`existing ${name} column does not match the authorized default contract`);
  }
}

async function ensureConsumptionOrderForeignKey(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute local_column
          ON local_column.attrelid = c.conrelid AND local_column.attnum = ANY(c.conkey)
        JOIN pg_attribute referenced_column
          ON referenced_column.attrelid = c.confrelid AND referenced_column.attnum = ANY(c.confkey)
       WHERE c.contype = 'f'
         AND c.conrelid = 'public.extruder_queues'::regclass
         AND c.confrelid = 'public.consumption_orders'::regclass
         AND c.conkey = ARRAY[local_column.attnum]::SMALLINT[]
         AND c.confkey = ARRAY[referenced_column.attnum]::SMALLINT[]
         AND local_column.attname = 'consumption_order_id'
         AND referenced_column.attname = 'id'
         AND c.confupdtype = 'c'
         AND c.confdeltype = 'n'
    ) AS valid,
    EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute local_column
          ON local_column.attrelid = c.conrelid AND local_column.attnum = ANY(c.conkey)
       WHERE c.contype = 'f'
         AND c.conrelid = 'public.extruder_queues'::regclass
         AND local_column.attname = 'consumption_order_id'
    ) AS has_foreign_key
  `, { transaction });
  if (rows?.[0]?.valid === true) return;
  if (rows?.[0]?.has_foreign_key === true) {
    fail('an existing consumption_order_id foreign key conflicts with the authorized target contract');
  }

  await queryInterface.addConstraint('extruder_queues', {
    fields: ['consumption_order_id'],
    type: 'foreign key',
    name: 'extruder_queues_consumption_order_id_fkey',
    references: { table: 'consumption_orders', field: 'id' },
    onUpdate: 'CASCADE',
    onDelete: 'SET NULL',
    transaction,
  });
  const [verified] = await queryInterface.sequelize.query(`
    SELECT EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_attribute local_column
          ON local_column.attrelid = c.conrelid AND local_column.attnum = ANY(c.conkey)
        JOIN pg_attribute referenced_column
          ON referenced_column.attrelid = c.confrelid AND referenced_column.attnum = ANY(c.confkey)
       WHERE c.contype = 'f'
         AND c.conrelid = 'public.extruder_queues'::regclass
         AND c.confrelid = 'public.consumption_orders'::regclass
         AND c.conkey = ARRAY[local_column.attnum]::SMALLINT[]
         AND c.confkey = ARRAY[referenced_column.attnum]::SMALLINT[]
         AND local_column.attname = 'consumption_order_id'
         AND referenced_column.attname = 'id'
         AND c.confupdtype = 'c'
         AND c.confdeltype = 'n'
    ) AS valid
  `, { transaction });
  if (verified?.[0]?.valid !== true) fail('consumption_order_id must reference consumption_orders(id) with CASCADE/SET NULL actions');
}

module.exports = {
  async up(queryInterface, Sequelize) {
    assertEnvironment();
    const transaction = await queryInterface.sequelize.transaction();
    try {
      // Keep every unqualified QueryInterface operation pinned to the sole allowed schema.
      await queryInterface.sequelize.query('SET LOCAL search_path TO public', { transaction });
      await assertDatabaseIdentity(queryInterface, transaction);
      let columns = await queryInterface.describeTable('extruder_queues', { transaction });

      if (!columns.consumption_order_id) {
        await queryInterface.addColumn('extruder_queues', 'consumption_order_id', {
          type: Sequelize.INTEGER,
          allowNull: true,
          references: { model: 'consumption_orders', key: 'id' },
          onUpdate: 'CASCADE',
          onDelete: 'SET NULL',
          comment: 'FK a consumption_orders si aplica',
        }, { transaction });
      }
      if (!columns.priority) {
        await queryInterface.addColumn('extruder_queues', 'priority', {
          type: Sequelize.INTEGER,
          allowNull: false,
          defaultValue: 1,
          comment: 'Nivel de prioridad en la cola (mayor número = mayor prioridad)',
        }, { transaction });
      }
      if (!columns.is_silo_kit) {
        await queryInterface.addColumn('extruder_queues', 'is_silo_kit', {
          type: Sequelize.BOOLEAN,
          allowNull: false,
          defaultValue: false,
          comment: 'Campo legado; las preparaciones actuales son mezclas completas y el PP del silo queda trazado en sus entradas.',
        }, { transaction });
      }
      if (!columns.output_pti_product_id) {
        await queryInterface.addColumn('extruder_queues', 'output_pti_product_id', {
          type: Sequelize.INTEGER,
          allowNull: true,
          comment: 'PTI de salida capturado al encolar la mezcla',
        }, { transaction });
      }

      columns = await queryInterface.describeTable('extruder_queues', { transaction });
      assertColumnContract(columns, 'consumption_order_id', { type: 'INTEGER', allowNull: true, defaultValue: null });
      assertColumnContract(columns, 'priority', { type: 'INTEGER', allowNull: false, defaultValue: 1 });
      assertColumnContract(columns, 'is_silo_kit', { type: 'BOOLEAN', allowNull: false, defaultValue: false });
      assertColumnContract(columns, 'output_pti_product_id', { type: 'INTEGER', allowNull: true, defaultValue: null });
      await ensureConsumptionOrderForeignKey(queryInterface, transaction);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback().catch(() => {});
      throw error;
    }
  },

  async down() {
    fail('forward-only schema repair; dropping queue columns could discard live operational values or break current runtime reads');
  },
};
