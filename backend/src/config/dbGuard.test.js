'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EnvironmentGuardError,
  validateAndResolveDbConfig,
  verifyDisposableTestTarget,
  verifyIndustrialDisposableTestTarget,
  assertLocalDatabaseOnly,
  INDUSTRIAL_DISPOSABLE_TEST_PROFILE,
  PROTECTED_MASTER_DATA_TABLES,
} = require('./dbGuard');

const INSTANCE_ID = 'b8c46b1a-7e3f-4f5d-9b6c-2a0d7e4f8c31';
const INDUSTRIAL_ENV = Object.freeze({
  APP_ENV: 'test',
  NODE_ENV: 'test',
  DB_TEST_PROFILE: 'industrial-disposable',
  DB_TEST_NAME: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name,
  DB_TEST_USER: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.runtimeRole,
  DB_TEST_PASSWORD: process.env.TRACEFLOW_DB_GUARD_TEST_PASSWORD || '',
  DB_TEST_INSTANCE_ID: INSTANCE_ID,
  DB_HOST: '127.0.0.1',
  DB_PORT: '5432',
  DATABASE_URL: '',
  REMOTE_DATABASE_URL: '',
});

function validGuardResponses() {
  const privileges = {
    datname: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name,
    owner: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.migratorRole,
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    runtime_connect: true,
    runtime_db_create: false,
    runtime_temp: false,
    dev_connect: false,
    qa_connect: false,
    dev_migrator_connect: false,
    qa_migrator_connect: false,
    migrator_connect: true,
    migrator_exists: true,
    migrator_superuser: false,
    migrator_createdb: false,
    migrator_createrole: false,
    migrator_has_memberships: false,
    public_access: false,
    public_table_write: false,
    public_sequence_write: false,
    default_table_write: false,
    default_public_sequence_write: false,
    public_schema_create: false,
    other_role_access: false,
    runtime_schema_create: false,
    has_memberships: false,
  };
  return [
    [{ db: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name, usr: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.runtimeRole, addr: '127.0.0.1/32', port: 5432 }],
    [privileges],
    [{ can_read: true, can_write: false }],
    [{ marker_value: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.marker }, { marker_value: INSTANCE_ID }],
    [],
    PROTECTED_MASTER_DATA_TABLES.map((table_name) => ({
      table_name,
      guard_triggers: 2,
      truncate_triggers: 1,
      delete_triggers: 1,
      enabled_guard_triggers: 2,
    })),
  ];
}

function mockedSequelize(responses) {
  let index = 0;
  return { query: async () => [responses[index++]] };
}

test('industrial-disposable resolves only its exact loopback DB and runtime role', { skip: !INDUSTRIAL_ENV.DB_TEST_PASSWORD }, () => {
  const cfg = validateAndResolveDbConfig(INDUSTRIAL_ENV);
  assert.equal(cfg.name, 'sistema_enterprise_qa_industrial_disposable');
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 5432);
  assert.equal(cfg.user, 'traceflow_test_disposable_app');
  assert.equal(assertLocalDatabaseOnly(INDUSTRIAL_ENV, { requireTestDb: true }).name, cfg.name);

  for (const invalid of [
    { ...INDUSTRIAL_ENV, DB_TEST_NAME: 'sistema_enterprise_test_disposable' },
    { ...INDUSTRIAL_ENV, DB_TEST_USER: 'traceflow_app_test' },
    { ...INDUSTRIAL_ENV, DB_TEST_INSTANCE_ID: '' },
    { ...INDUSTRIAL_ENV, DB_TEST_INSTANCE_ID: 'not-a-uuid' },
    { ...INDUSTRIAL_ENV, DB_HOST: 'localhost' },
    { ...INDUSTRIAL_ENV, DB_PORT: '5433' },
    { ...INDUSTRIAL_ENV, DB_TEST_PROFILE: 'industrial' },
  ]) {
    assert.throws(() => validateAndResolveDbConfig(invalid), EnvironmentGuardError);
  }
});

test('Sequelize CLI selects the isolated industrial database and migrator role without connecting', { skip: !INDUSTRIAL_ENV.DB_TEST_PASSWORD }, () => {
  const backendDir = require('node:path').resolve(__dirname, '../..');
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const config = require('./src/config/sequelize-cli.config');
    process.stdout.write(JSON.stringify({ database: config.test.database, username: config.test.username, host: config.test.host, port: config.test.port }));
  `], {
    cwd: backendDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      APP_ENV: 'test',
      NODE_ENV: 'test',
      DB_TEST_PROFILE: 'industrial-disposable',
      DB_TEST_NAME: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name,
      DB_TEST_USER: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.runtimeRole,
      DB_TEST_PASSWORD: INDUSTRIAL_ENV.DB_TEST_PASSWORD,
      DB_TEST_INSTANCE_ID: INSTANCE_ID,
      DB_HOST: '127.0.0.1',
      DB_PORT: '5432',
      DATABASE_URL: '',
      TRACEFLOW_INDUSTRIAL_DISPOSABLE_MIGRATOR_USER: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.migratorRole,
      TRACEFLOW_INDUSTRIAL_DISPOSABLE_MIGRATOR_PASSWORD: INDUSTRIAL_ENV.DB_TEST_PASSWORD,
    },
  });
  assert.equal(child.status, 0, child.stderr);
  const output = child.stdout.split(/\r?\n/).find((line) => line.startsWith('{'));
  assert.ok(output, child.stdout);
  assert.deepEqual(JSON.parse(output), {
    database: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name,
    username: INDUSTRIAL_DISPOSABLE_TEST_PROFILE.migratorRole,
    host: '127.0.0.1',
    port: 5432,
  });
});

test('industrial-disposable checks owner, marker, least privilege and all 60 active Master Data guards', { skip: !INDUSTRIAL_ENV.DB_TEST_PASSWORD }, async () => {
  const result = await verifyIndustrialDisposableTestTarget(mockedSequelize(validGuardResponses()), INDUSTRIAL_ENV);
  assert.equal(result.owner, INDUSTRIAL_DISPOSABLE_TEST_PROFILE.migratorRole);
  assert.equal(result.marker, INDUSTRIAL_DISPOSABLE_TEST_PROFILE.marker);
  assert.equal(result.addr, '127.0.0.1');

  const checks = [
    (rows) => { rows[1][0].owner = 'postgres'; },
    (rows) => { rows[1][0].runtime_db_create = true; },
    (rows) => { rows[1][0].runtime_temp = true; },
    (rows) => { rows[1][0].runtime_schema_create = true; },
    (rows) => { rows[1][0].public_access = true; },
    (rows) => { rows[1][0].public_sequence_write = true; },
    (rows) => { rows[1][0].default_public_sequence_write = true; },
    (rows) => { rows[1][0].public_schema_create = true; },
    (rows) => { rows[1][0].other_role_access = true; },
    (rows) => { rows[1][0].dev_connect = true; },
    (rows) => { rows[1][0].qa_connect = true; },
    (rows) => { rows[1][0].dev_migrator_connect = true; },
    (rows) => { rows[1][0].qa_migrator_connect = true; },
    (rows) => { rows[1][0].migrator_has_memberships = true; },
    (rows) => { rows[3][0].marker_value = 'wrong-marker'; },
    (rows) => { rows[5][0].guard_triggers = 1; },
    (rows) => { rows[5][0].enabled_guard_triggers = 1; },
    (rows) => { rows[5].pop(); },
  ];
  for (const mutate of checks) {
    const responses = structuredClone(validGuardResponses());
    mutate(responses);
    await assert.rejects(
      () => verifyIndustrialDisposableTestTarget(mockedSequelize(responses), INDUSTRIAL_ENV),
      EnvironmentGuardError
    );
  }
});

test('dbGuard uses PostgreSQL tgtype bits for DELETE=8 and TRUNCATE=32', { skip: !INDUSTRIAL_ENV.DB_TEST_PASSWORD }, async () => {
  const responses = validGuardResponses();
  const statements = [];
  let index = 0;
  const sequelize = { query: async (sql) => { statements.push(sql); return [responses[index++]]; } };
  await verifyIndustrialDisposableTestTarget(sequelize, INDUSTRIAL_ENV);
  assert.match(statements[5], /\(t\.tgtype & 32\) <> 0\)::int AS truncate_triggers/);
  assert.match(statements[5], /\(t\.tgtype & 8\) <> 0 AND \(t\.tgtype & 32\) = 0\)::int AS delete_triggers/);
});
test('existing disposable test-write guard dispatches the industrial profile through its stricter checks', { skip: !INDUSTRIAL_ENV.DB_TEST_PASSWORD }, async () => {
  const result = await verifyDisposableTestTarget(mockedSequelize(validGuardResponses()), INDUSTRIAL_ENV);
  assert.equal(result.marker, INDUSTRIAL_DISPOSABLE_TEST_PROFILE.marker);
});


