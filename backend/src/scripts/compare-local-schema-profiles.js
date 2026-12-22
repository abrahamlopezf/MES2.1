'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const dotenv = require('dotenv');
const { validateAndResolveDbConfig } = require('../config/dbGuard');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const EXPECTED_TARGETS = Object.freeze({
  dev: { database: 'sistema_enterprise', role: 'traceflow_app_local' },
  qa: { database: 'sistema_enterprise_test', role: 'traceflow_app_test' },
  disposable: { database: 'sistema_enterprise_test_disposable', role: 'traceflow_test_disposable_app' },
});

function readEnvFile(filename) {
  const filePath = path.join(BACKEND_ROOT, filename);
  return fs.existsSync(filePath) ? dotenv.parse(fs.readFileSync(filePath)) : {};
}

function resolveProfiles() {
  const base = { ...readEnvFile('.env'), ...process.env };
  const qa = { ...base, ...readEnvFile('.env.test'), APP_ENV: 'test', NODE_ENV: 'test', DB_TEST_PROFILE: 'permanent' };
  const disposable = { ...base, ...readEnvFile('.env.disposable.local'), APP_ENV: 'test', NODE_ENV: 'test', DB_TEST_PROFILE: 'disposable' };

  return {
    dev: { ...base, APP_ENV: 'local', NODE_ENV: 'development', DB_NAME: EXPECTED_TARGETS.dev.database },
    qa: { ...qa, DB_TEST_NAME: EXPECTED_TARGETS.qa.database },
    disposable: { ...disposable, DB_TEST_NAME: EXPECTED_TARGETS.disposable.database },
  };
}

async function queryRows(client, sql) {
  return (await client.query(sql)).rows;
}

async function captureSchema(client) {
  const snapshot = {};
  snapshot.tables = await queryRows(client, `
    SELECT c.relname AS name, c.relkind AS kind,
           c.relpersistence AS persistence,
           c.relrowsecurity AS row_security,
           c.relforcerowsecurity AS force_row_security
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm')
     ORDER BY c.relname
  `);
  snapshot.columns = await queryRows(client, `
    SELECT c.relname AS table_name, a.attname AS column_name,
           a.attnum AS position, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null,
           pg_get_expr(d.adbin, d.adrelid) AS default_expression,
           a.attidentity AS identity_kind, a.attgenerated AS generated_kind,
           CASE WHEN a.attcollation = 0 THEN NULL
             ELSE format('%I.%I', cn.nspname, co.collname) END AS collation
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_collation co ON co.oid = a.attcollation
      LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum
  `);
  snapshot.constraints = await queryRows(client, `
    SELECT table_row.relname AS table_name, con.contype AS type,
           pg_get_constraintdef(con.oid, true) AS definition,
           con.convalidated AS validated,
           con.condeferrable AS deferrable,
           con.condeferred AS initially_deferred,
           count(*)::int AS copies,
           array_agg(con.conname ORDER BY con.conname) AS names
      FROM pg_constraint con
      JOIN pg_class table_row ON table_row.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = table_row.relnamespace
     WHERE n.nspname = 'public' AND con.contype <> 'n'
     GROUP BY table_row.relname, con.contype, pg_get_constraintdef(con.oid, true),
              con.convalidated, con.condeferrable, con.condeferred
     ORDER BY table_row.relname, con.contype, definition
  `);
  snapshot.indexes = await queryRows(client, `
    SELECT table_row.relname AS table_name, index_row.relname AS name,
           pg_get_indexdef(index_row.oid) AS definition,
           ix.indisprimary AS primary, ix.indisunique AS unique,
           ix.indisvalid AS valid, ix.indisready AS ready
      FROM pg_index ix
      JOIN pg_class table_row ON table_row.oid = ix.indrelid
      JOIN pg_class index_row ON index_row.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = table_row.relnamespace
     WHERE n.nspname = 'public'
     ORDER BY table_row.relname, index_row.relname
  `);
  snapshot.enums = await queryRows(client, `
    SELECT type_row.typname AS name, labels.enumlabel AS label,
           labels.enumsortorder AS position
      FROM pg_type type_row
      JOIN pg_namespace n ON n.oid = type_row.typnamespace
      JOIN pg_enum labels ON labels.enumtypid = type_row.oid
     WHERE n.nspname = 'public'
     ORDER BY type_row.typname, labels.enumsortorder
  `);
  snapshot.sequences = await queryRows(client, `
    SELECT sequence_row.relname AS name,
           format_type(sequence.seqtypid, NULL) AS type,
           sequence.seqstart AS start, sequence.seqincrement AS increment,
           sequence.seqmin AS min, sequence.seqmax AS max,
           sequence.seqcache AS cache, sequence.seqcycle AS cycle,
           table_row.relname AS owned_table, column_row.attname AS owned_column
      FROM pg_class sequence_row
      JOIN pg_namespace n ON n.oid = sequence_row.relnamespace
      JOIN pg_sequence sequence ON sequence.seqrelid = sequence_row.oid
      LEFT JOIN pg_depend dep ON dep.objid = sequence_row.oid AND dep.deptype IN ('a', 'i')
      LEFT JOIN pg_class table_row ON table_row.oid = dep.refobjid
      LEFT JOIN pg_attribute column_row ON column_row.attrelid = dep.refobjid AND column_row.attnum = dep.refobjsubid
     WHERE n.nspname = 'public' AND sequence_row.relkind = 'S'
     ORDER BY sequence_row.relname
  `);
  snapshot.functions = await queryRows(client, `
    SELECT p.proname AS name,
           pg_get_function_identity_arguments(p.oid) AS arguments,
           pg_get_function_result(p.oid) AS result,
           l.lanname AS language,
           p.prosecdef AS security_definer,
           p.provolatile AS volatility,
           md5(p.prosrc) AS source_md5
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
     WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
     ORDER BY p.proname, arguments
  `);
  snapshot.triggers = await queryRows(client, `
    SELECT table_row.relname AS table_name, trigger.tgname AS name,
           trigger.tgenabled AS enabled,
           pg_get_triggerdef(trigger.oid, true) AS definition
      FROM pg_trigger trigger
      JOIN pg_class table_row ON table_row.oid = trigger.tgrelid
      JOIN pg_namespace n ON n.oid = table_row.relnamespace
     WHERE n.nspname = 'public' AND NOT trigger.tgisinternal
     ORDER BY table_row.relname, trigger.tgname
  `);
  snapshot.extensions = await queryRows(client, `
    SELECT extension.extname AS name, extension.extversion AS version,
           schema_row.nspname AS schema
      FROM pg_extension extension
      JOIN pg_namespace schema_row ON schema_row.oid = extension.extnamespace
     ORDER BY extension.extname
  `);
  const [migrationTable] = await queryRows(client, "SELECT to_regclass('public.sequelize_meta') IS NOT NULL AS exists");
  snapshot.migration_access = migrationTable.exists ? 'denied' : 'table_missing';
  snapshot.migrations = [];
  if (migrationTable.exists) {
    try {
      snapshot.migrations = await queryRows(client, 'SELECT name FROM public.sequelize_meta ORDER BY name');
      snapshot.migration_access = 'available';
    } catch (error) {
      if (error.code !== '42501') throw error;
    }
  }
  return snapshot;
}

function keyFor(category, row) {
  switch (category) {
    case 'columns': return `${row.table_name}.${row.column_name}`;
    case 'constraints': return `${row.table_name}|${row.type}|${row.definition}|${row.validated}|${row.deferrable}|${row.initially_deferred}`;
    case 'indexes': return `${row.table_name}.${row.name}`;
    case 'enums': return `${row.name}.${row.position}`;
    case 'functions': return `${row.name}(${row.arguments})`;
    case 'triggers': return `${row.table_name}.${row.name}`;
    case 'migrations': return row.name;
    default: return row.name;
  }
}

function compareCategory(category, leftRows, rightRows) {
  const left = new Map(leftRows.map((row) => [keyFor(category, row), row]));
  const right = new Map(rightRows.map((row) => [keyFor(category, row), row]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [key, row] of right) {
    if (!left.has(key)) added.push({ key, row });
    else {
      const before = left.get(key);
      const comparableBefore = category === 'columns' ? { ...before, position: undefined } : before;
      const comparableAfter = category === 'columns' ? { ...row, position: undefined } : row;
      if (JSON.stringify(comparableBefore) !== JSON.stringify(comparableAfter)) changed.push({ key, before, after: row });
    }
  }
  for (const [key, row] of left) if (!right.has(key)) removed.push({ key, row });
  return { added, removed, changed, counts: { added: added.length, removed: removed.length, changed: changed.length } };
}

function captureModelAssociations() {
  const modelRegistry = require('../database/models');
  const models = Object.entries(modelRegistry).filter(([, value]) => value && value.associations);
  const associations = models.flatMap(([modelName, model]) => Object.values(model.associations).map((association) => ({
    source: modelName,
    alias: association.as,
    target: association.target.name,
    type: association.associationType,
    foreignKey: typeof association.foreignKey === 'string' ? association.foreignKey : association.foreignKey?.name,
  })));
  return { model_count: models.length, association_count: associations.length, associations };
}

async function captureProfile(name, rawEnv) {
  const expected = EXPECTED_TARGETS[name];
  const config = validateAndResolveDbConfig(rawEnv);
  if (config.name !== expected.database || config.user !== expected.role || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(config.host)) {
    throw new Error(`Perfil ${name} rechazado: destino local o rol efectivo no coincide con la lista permitida.`);
  }
  const client = new Client({
    host: config.host,
    port: config.port,
    database: config.name,
    user: config.user,
    password: config.password,
    ssl: false,
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const [identity] = await queryRows(client, `
      SELECT current_database() AS database, current_user AS role,
             host(inet_server_addr()) AS server, inet_server_port() AS port,
             pg_get_userbyid(d.datdba) AS owner
        FROM pg_database d WHERE d.datname = current_database()
    `);
    if (identity.database !== expected.database || identity.role !== expected.role || identity.server !== '127.0.0.1' || Number(identity.port) !== 5432) {
      throw new Error(`Identidad efectiva inesperada para el perfil ${name}.`);
    }
    const schema = await captureSchema(client);
    await client.query('COMMIT');
    return { identity, schema };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function captureDisposableMigrationRegistry(rawEnv) {
  const runtimeConfig = validateAndResolveDbConfig(rawEnv);
  const user = rawEnv.TRACEFLOW_DISPOSABLE_MIGRATOR_USER;
  const password = rawEnv.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD;
  if (user !== 'traceflow_test_disposable_migrator' || !password) {
    return { status: 'unavailable', count: null, rows: [] };
  }

  const client = new Client({
    host: runtimeConfig.host,
    port: runtimeConfig.port,
    database: runtimeConfig.name,
    user,
    password,
    ssl: false,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const [identity] = await queryRows(client, `
      SELECT current_database() AS database, current_user AS role,
             host(inet_server_addr()) AS server, inet_server_port() AS port,
             pg_get_userbyid(d.datdba) AS owner,
             r.rolsuper AS superuser, r.rolcreatedb AS createdb,
             r.rolcreaterole AS createrole, r.rolreplication AS replication,
             r.rolbypassrls AS bypassrls
        FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
       WHERE d.datname = current_database()
    `);
    if (!identity || identity.database !== EXPECTED_TARGETS.disposable.database ||
        identity.role !== user || identity.server !== '127.0.0.1' || Number(identity.port) !== 5432 ||
        identity.owner !== user || identity.superuser || identity.createdb || identity.createrole ||
        identity.replication || identity.bypassrls) {
      throw new Error('Consulta de migraciones rechazada: identidad del migrador desechable no coincide.');
    }
    const rows = await queryRows(client, 'SELECT name FROM public.sequelize_meta ORDER BY name');
    await client.query('COMMIT');
    return { status: 'available_via_migrator', count: rows.length, rows };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '42501') return { status: 'denied', count: null, rows: [] };
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const profiles = resolveProfiles();
  const captured = {};
  for (const name of Object.keys(EXPECTED_TARGETS)) captured[name] = await captureProfile(name, profiles[name]);
  if (captured.disposable.schema.migration_access === 'denied') {
    const migrationRegistry = await captureDisposableMigrationRegistry(profiles.disposable);
    captured.disposable.schema.migrations = migrationRegistry.rows;
    captured.disposable.schema.migration_access = migrationRegistry.status;
  }

  Object.assign(process.env, profiles.disposable, {
    APP_ENV: 'test',
    NODE_ENV: 'test',
    DB_TEST_PROFILE: 'disposable',
  });
  const associations = captureModelAssociations();
  const categories = ['tables', 'columns', 'constraints', 'indexes', 'enums', 'sequences', 'functions', 'triggers', 'extensions'];
  const migrationAccess = Object.fromEntries(Object.entries(captured).map(([name, profile]) => [name, {
    status: profile.schema.migration_access,
    count: profile.schema.migration_access.startsWith('available') ? profile.schema.migrations.length : null,
  }]));
  const comparableMigrationLists = Object.values(migrationAccess).every(({ status }) => status.startsWith('available'));
  if (comparableMigrationLists) categories.push('migrations');
  const comparisons = {};
  for (const [left, right] of [['dev', 'qa'], ['qa', 'disposable'], ['dev', 'disposable']]) {
    comparisons[`${left}_to_${right}`] = Object.fromEntries(categories.map((category) => [
      category,
      compareCategory(category, captured[left].schema[category], captured[right].schema[category]),
    ]));
  }

  const result = {
    generated_at: new Date().toISOString(),
    read_only: true,
    profiles: Object.fromEntries(Object.entries(captured).map(([name, profile]) => [name, {
      identity: profile.identity,
      counts: Object.fromEntries(categories.map((category) => [category, profile.schema[category].length])),
      migrations: migrationAccess[name],
    }])),
    sequelize_associations: associations,
    comparisons,
  };
  const outIndex = process.argv.indexOf('--out');
  if (outIndex >= 0) {
    const outputPath = path.resolve(process.argv[outIndex + 1] || '');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(`Comparación de esquemas abortada: ${error.message}`);
  process.exitCode = 1;
});
