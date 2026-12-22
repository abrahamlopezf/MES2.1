'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const {
  EnvironmentGuardError,
  resolveAppEnv,
  validateAndResolveDbConfig,
  verifyPostgresConnectionIdentity,
  assertLocalDatabaseOnly,
  assertSequelizeCliProfile,
  verifyDisposableTestTarget,
} = require('../src/config/dbGuard');
const { assertDisposableApiTarget } = require('../src/scripts/testWriteGuard');

const BASE_LOCAL_ENV = Object.freeze({
  APP_ENV: 'local',
  NODE_ENV: 'development',
  DB_HOST: '127.0.0.1',
  DB_PORT: '5432',
  DB_NAME: 'sistema_enterprise',
  DB_USER: 'traceflow_app_local',
  DB_PASSWORD: 'dummy_local_password',
  DB_TEST_USER: 'traceflow_app_test',
  DB_TEST_PASSWORD: 'dummy_test_password',
  DATABASE_URL: '',
  REMOTE_DATABASE_URL: '',
});

test('1. Configuración local válida permite resolver e iniciar el sistema en perfil local y test', () => {
  const localCfg = validateAndResolveDbConfig({ ...BASE_LOCAL_ENV });
  assert.equal(localCfg.appEnv, 'local');
  assert.equal(localCfg.isLocalOrTest, true);
  assert.equal(localCfg.useDatabaseUrl, false);
  assert.equal(localCfg.host, '127.0.0.1');
  assert.equal(localCfg.port, 5432);
  assert.equal(localCfg.name, 'sistema_enterprise');
  assert.equal(localCfg.user, 'traceflow_app_local');

  const testCfg = validateAndResolveDbConfig({
    ...BASE_LOCAL_ENV,
    APP_ENV: 'test',
    NODE_ENV: 'test',
    DB_NAME: 'sistema_enterprise_test',
  });
  assert.equal(testCfg.appEnv, 'test');
  assert.equal(testCfg.name, 'sistema_enterprise_test');
  assert.equal(testCfg.user, 'traceflow_app_test');
  assert.equal(testCfg.password, 'dummy_test_password');
});

test('1a. Los perfiles locales fallan cerrados si faltan credenciales específicas', () => {
  assert.throws(
    () => validateAndResolveDbConfig({ ...BASE_LOCAL_ENV, DB_USER: undefined }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'MISSING_DB_USER'
  );
  assert.throws(
    () => validateAndResolveDbConfig({ ...BASE_LOCAL_ENV, DB_PASSWORD: '' }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'MISSING_DB_PASSWORD'
  );
  assert.throws(
    () => validateAndResolveDbConfig({ ...BASE_LOCAL_ENV, APP_ENV: 'test', DB_NAME: 'sistema_enterprise_test', DB_TEST_PASSWORD: '' }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'MISSING_DB_PASSWORD'
  );
});

test('2. URL remota (Neon Cloud / AWS / Render) es rechazada antes de conectarse en local o test', () => {
  const dummyNeonUrl = 'postgresql://fake_user:fake_pass@ep-dummy-host-12345.us-east-1.aws.neon.tech/neondb?sslmode=require';

  for (const urlVar of ['DATABASE_URL', 'REMOTE_DATABASE_URL', 'NEON_DATABASE_URL', 'POSTGRES_URL']) {
    assert.throws(
      () =>
        validateAndResolveDbConfig({
          ...BASE_LOCAL_ENV,
          [urlVar]: dummyNeonUrl,
        }),
      (err) =>
        err instanceof EnvironmentGuardError &&
        err.code === 'REMOTE_URL_FORBIDDEN_IN_LOCAL' &&
        !err.message.includes('fake_pass')
    );
  }
});

test('3. Configuración desconocida o host no local en DB_HOST es rechazada fail-closed', () => {
  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        APP_ENV: 'staging_unknown',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'INVALID_APP_ENV'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        DB_HOST: '10.20.30.40',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'NON_LOCAL_DB_HOST_REJECTED'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        DB_HOST: 'ep-dummy.us-east-1.aws.neon.tech',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'NON_LOCAL_DB_HOST_REJECTED'
  );
});

test('4. Base de datos no autorizada (neondb/production o base dev en APP_ENV=test) es rechazada', () => {
  for (const forbiddenDb of ['neondb', 'production', 'traceflow_prod', 'traceflow_uat']) {
    assert.throws(
      () =>
        validateAndResolveDbConfig({
          ...BASE_LOCAL_ENV,
          DB_NAME: forbiddenDb,
        }),
      (err) => err instanceof EnvironmentGuardError && err.code === 'UNAUTHORIZED_DB_NAME'
    );
  }

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        APP_ENV: 'test',
        NODE_ENV: 'test',
        DB_NAME: 'sistema_enterprise',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'TEST_DATABASE_NOT_AUTHORIZED'
  );
});

test('5. Variable heredada del sistema operativo (PGHOST / DATABASE_URL) no puede sustituir la conexión local', () => {
  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        PGHOST: 'ep-inherited.us-east-1.aws.neon.tech',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'INHERITED_PGHOST_FORBIDDEN'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        DATABASE_URL: 'postgresql://user:pass@db.external-cloud.example.com:5432/prod',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'REMOTE_URL_FORBIDDEN_IN_LOCAL'
  );
});

test('6. Cambiar NODE_ENV=production no habilita una conexión remota en ambiente local', () => {
  // Caso A: APP_ENV=local explícito pero un script cambia NODE_ENV='production' y tiene DATABASE_URL remota
  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        APP_ENV: 'local',
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@ep-dummy.us-east-1.aws.neon.tech/neondb',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'REMOTE_URL_FORBIDDEN_IN_LOCAL'
  );

  // Caso B: Sin APP_ENV definido, alguien cambia NODE_ENV='production' mientras DB_HOST es local
  assert.throws(
    () =>
      resolveAppEnv({
        NODE_ENV: 'production',
        DB_HOST: '127.0.0.1',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'AMBIGUOUS_NODE_ENV_ESCALATION'
  );

  assert.throws(
    () => resolveAppEnv({ NODE_ENV: 'production' }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'APP_ENV_REQUIRED'
  );
});

test('7. Configuración incompleta o malformada falla de manera segura (fail-closed)', () => {
  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        DB_NAME: '   ',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'EMPTY_DB_NAME'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        ...BASE_LOCAL_ENV,
        DB_PORT: 'not_a_port',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'INVALID_DB_PORT'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        APP_ENV: 'production',
        NODE_ENV: 'production',
        DATABASE_URL: '',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'MISSING_REMOTE_DATABASE_URL'
  );

  assert.throws(
    () =>
      validateAndResolveDbConfig({
        APP_ENV: 'uat',
        NODE_ENV: 'production',
        DATABASE_URL: 'http://not-postgres.example.com/db',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'INVALID_CONNECTION_PROTOCOL'
  );
});

test('8. Verificación post-conexión rechaza servidor cuya dirección efectiva o base de datos no coincida', async () => {
  const expected = validateAndResolveDbConfig({ ...BASE_LOCAL_ENV });

  const validMockSequelize = {
    query: async () => [[{ db: 'sistema_enterprise', usr: 'traceflow_app_local', addr: '127.0.0.1', port: 5432 }]],
  };
  const identity = await verifyPostgresConnectionIdentity(validMockSequelize, expected);
  assert.equal(identity.db, 'sistema_enterprise');

  const remoteAddrMockSequelize = {
    query: async () => [[{ db: 'sistema_enterprise', usr: 'traceflow_app_local', addr: '54.210.10.15', port: 5432 }]],
  };
  await assert.rejects(
    () => verifyPostgresConnectionIdentity(remoteAddrMockSequelize, expected),
    (err) => err instanceof EnvironmentGuardError && err.code === 'POST_CONNECT_REMOTE_ADDR_DETECTED'
  );

  const wrongDbMockSequelize = {
    query: async () => [[{ db: 'neondb', usr: 'traceflow_app_local', addr: '127.0.0.1', port: 5432 }]],
  };
  await assert.rejects(
    () => verifyPostgresConnectionIdentity(wrongDbMockSequelize, expected),
    (err) => err instanceof EnvironmentGuardError && err.code === 'POST_CONNECT_DB_MISMATCH'
  );

  const wrongUserMockSequelize = {
    query: async () => [[{ db: 'sistema_enterprise', usr: 'postgres', addr: '127.0.0.1', port: 5432 }]],
  };
  await assert.rejects(
    () => verifyPostgresConnectionIdentity(wrongUserMockSequelize, expected),
    (err) => err instanceof EnvironmentGuardError && err.code === 'POST_CONNECT_USER_MISMATCH'
  );

  assert.throws(
    () =>
      assertLocalDatabaseOnly({
        APP_ENV: 'production',
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@ep-prod.neon.tech/neondb?sslmode=verify-full',
      }),
    (err) => err instanceof EnvironmentGuardError && err.code === 'LOCAL_ONLY_OPERATION_BLOCKED'
  );

  const remote = validateAndResolveDbConfig({
    APP_ENV: 'production',
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://traceflow_app_prod:fake@db.example.net:5432/traceflow_prod?sslmode=verify-full',
  });
  const remoteRuntime = {
    query: async () => [[{
      db: 'traceflow_prod', usr: 'traceflow_app_prod', addr: '203.0.113.8', port: 5432,
      owner: 'traceflow_prod_migrator', rolsuper: false, rolcreatedb: false, rolcreaterole: false,
    }]],
  };
  assert.equal((await verifyPostgresConnectionIdentity(remoteRuntime, remote)).db, 'traceflow_prod');
  const remoteOwnerRuntime = {
    query: async () => [[{
      db: 'traceflow_prod', usr: 'traceflow_prod_migrator', addr: '203.0.113.8', port: 5432,
      owner: 'traceflow_prod_migrator', rolsuper: false, rolcreatedb: false, rolcreaterole: false,
    }]],
  };
  await assert.rejects(
    () => verifyPostgresConnectionIdentity(remoteOwnerRuntime, remote),
    (err) => err instanceof EnvironmentGuardError && err.code === 'REMOTE_RUNTIME_ROLE_REJECTED'
  );
});

test('9. Sequelize CLI no puede escoger perfiles remotos desde un ambiente local o QA', (t) => {
  const local = validateAndResolveDbConfig({ ...BASE_LOCAL_ENV });
  const qa = validateAndResolveDbConfig({ ...BASE_LOCAL_ENV, APP_ENV: 'test', NODE_ENV: 'test', DB_NAME: 'sistema_enterprise_test' });
  const production = validateAndResolveDbConfig({ APP_ENV: 'production', NODE_ENV: 'production', DATABASE_URL: 'postgresql://fake:fake@db.invalid.example/prod?sslmode=verify-full' });

  assert.equal(assertSequelizeCliProfile('development', local), 'development');
  assert.throws(() => assertSequelizeCliProfile('production', local), (err) => err.code === 'SEQUELIZE_CLI_PROFILE_MISMATCH');
  assert.throws(() => assertSequelizeCliProfile('uat', local), (err) => err.code === 'SEQUELIZE_CLI_PROFILE_MISMATCH');
  assert.throws(() => assertSequelizeCliProfile('test', local), (err) => err.code === 'SEQUELIZE_CLI_TEST_PROFILE_REQUIRED');
  assert.equal(assertSequelizeCliProfile('test', qa), 'test');
  assert.equal(assertSequelizeCliProfile('production', production), 'production');
  assert.throws(() => assertSequelizeCliProfile('development', production), (err) => err.code === 'SEQUELIZE_CLI_LOCAL_PROFILE_MISMATCH');

  // Exercise the actual sequelize-cli config loader. It must fail before a
  // connection can be attempted when a local shell asks for --env production.
  const backendDir = path.resolve(__dirname, '..');
  const child = spawnSync(process.execPath, [
    '-e',
    "process.argv.push('--env', 'production'); require('./src/config/sequelize-cli.config')",
  ], {
    cwd: backendDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      APP_ENV: 'local',
      NODE_ENV: 'development',
      DB_HOST: '127.0.0.1',
      DB_PORT: '5432',
      DB_NAME: 'sistema_enterprise',
      DB_USER: 'traceflow_app_local',
      DB_PASSWORD: 'dummy_local_password',
      DATABASE_URL: '',
    },
  });
  if (`${child.stdout}\n${child.stderr}`.includes("Cannot find module 'dotenv'")) {
    t.diagnostic('Validación de carga CLI NOT EXECUTED: dotenv no está instalado en este worktree. Las reglas puras anteriores sí fueron verificadas.');
    return;
  }
  assert.notEqual(child.status, 0);
  assert.match(`${child.stdout}\n${child.stderr}`, /SEQUELIZE_CLI_PROFILE_MISMATCH/);
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /fake_pass|postgresql:\/\//);

  const permanentQaMigration = spawnSync(process.execPath, [
    '-e',
    "require('./src/config/sequelize-cli.config')",
  ], {
    cwd: backendDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      APP_ENV: 'test',
      NODE_ENV: 'test',
      DB_TEST_PROFILE: 'permanent',
      DB_TEST_NAME: 'sistema_enterprise_test',
      DB_TEST_USER: 'traceflow_app_test',
      DB_TEST_PASSWORD: 'dummy_local_password',
      DB_HOST: '127.0.0.1',
      DB_PORT: '5432',
      DATABASE_URL: '',
    },
  });
  assert.notEqual(permanentQaMigration.status, 0);
  assert.match(`${permanentQaMigration.stdout}\n${permanentQaMigration.stderr}`, /SEQUELIZE_CLI_PERMANENT_QA_BLOCKED/);
  assert.doesNotMatch(`${permanentQaMigration.stdout}\n${permanentQaMigration.stderr}`, /dummy_local_password/);
});

test('10. El perfil de escritura desechable exige destino, rol, endpoint e identidad exactos', async () => {
  const disposable = {
    ...BASE_LOCAL_ENV,
    APP_ENV: 'test',
    NODE_ENV: 'test',
    DB_TEST_PROFILE: 'disposable',
    DB_TEST_NAME: 'sistema_enterprise_test_disposable',
    DB_TEST_USER: 'traceflow_test_disposable_app',
    DB_TEST_INSTANCE_ID: 'a1b2c3d4-e5f6-4789-8123-abcdef012345',
  };
  assert.equal(validateAndResolveDbConfig(disposable).name, 'sistema_enterprise_test_disposable');
  for (const invalid of [
    { ...disposable, DB_TEST_NAME: 'old_test_snapshot' },
    { ...disposable, DB_TEST_USER: 'traceflow_app_test' },
    { ...disposable, DB_PORT: '5433' },
    { ...disposable, DB_TEST_INSTANCE_ID: '' },
    { ...disposable, DB_TEST_PROFILE: 'e2e' },
  ]) {
    assert.throws(() => validateAndResolveDbConfig(invalid), EnvironmentGuardError);
  }
  await assert.rejects(() => verifyDisposableTestTarget({ query: async () => { throw new Error('must not connect'); } }, {
    ...BASE_LOCAL_ENV, APP_ENV: 'test', NODE_ENV: 'test', DB_NAME: 'sistema_enterprise_test',
  }), (err) => err instanceof EnvironmentGuardError && err.code === 'DISPOSABLE_PROFILE_REQUIRED');
});

test('11. La verificación desechable falla cerrada si identidad, privilegios o marcador no coinciden', async () => {
  const disposable = {
    ...BASE_LOCAL_ENV, APP_ENV: 'test', NODE_ENV: 'test', DB_TEST_PROFILE: 'disposable',
    DB_TEST_NAME: 'sistema_enterprise_test_disposable', DB_TEST_USER: 'traceflow_test_disposable_app',
    DB_TEST_INSTANCE_ID: 'a1b2c3d4-e5f6-4789-8123-abcdef012345',
  };
  const validRows = [
    [{ db: 'sistema_enterprise_test_disposable', usr: 'traceflow_test_disposable_app', addr: '127.0.0.1/32', port: 5432 }],
    [{ datname: 'sistema_enterprise_test_disposable', owner: 'traceflow_test_disposable_migrator', rolsuper: false, rolcreatedb: false, rolcreaterole: false, runtime_connect: true, runtime_db_create: false, runtime_temp: false, dev_connect: false, qa_connect: false, migrator_connect: true, migrator_exists: true, migrator_superuser: false, migrator_createdb: false, migrator_createrole: false, migrator_has_memberships: false, public_table_write: false, default_table_write: false, runtime_schema_create: false, has_memberships: false }],
    [{ can_read: true, can_write: false }],
    [{ marker_value: 'traceflow-qa-disposable-v1' }, { marker_value: disposable.DB_TEST_INSTANCE_ID }],
    [],
  ];
  let call = 0;
  const sequelize = { query: async () => [validRows[call++]] };
  const identity = await verifyDisposableTestTarget(sequelize, disposable);
  assert.equal(identity.addr, '127.0.0.1');
  assert.equal(identity.owner, 'traceflow_test_disposable_migrator');
  assert.equal(identity.marker, 'traceflow-qa-disposable-v1');

  for (const mutate of [
    (rows) => { rows[0][0].addr = '10.0.0.3'; },
    (rows) => { rows[1][0].owner = 'postgres'; },
    (rows) => { rows[1][0].qa_connect = true; },
    (rows) => { rows[1][0].public_access = true; },
    (rows) => { rows[1][0].public_table_write = true; },
    (rows) => { rows[1][0].default_table_write = true; },
    (rows) => { rows[1][0].migrator_createdb = true; },
    (rows) => { rows[2][0].can_write = true; },
    (rows) => { rows[3][0].marker_value = 'wrong-marker'; },
    (rows) => { rows[4].push({ table_name: 'extrusoras_formulas' }); },
  ]) {
    const rows = structuredClone(validRows);
    mutate(rows);
    let index = 0;
    await assert.rejects(
      () => verifyDisposableTestTarget({ query: async () => [rows[index++]] }, disposable),
      EnvironmentGuardError,
      `se esperaba rechazo para ${mutate.toString()}`
    );
  }
});
test('12. La guarda HTTP acepta la confirmación opaca del servidor sin requerir metadatos de conexión', async (t) => {
  const instanceId = 'a1b2c3d4-e5f6-4789-8123-abcdef012345';
  const disposable = {
    ...BASE_LOCAL_ENV,
    APP_ENV: 'test',
    NODE_ENV: 'test',
    DB_TEST_PROFILE: 'disposable',
    DB_TEST_NAME: 'sistema_enterprise_test_disposable',
    DB_TEST_USER: 'traceflow_test_disposable_app',
    DB_TEST_INSTANCE_ID: instanceId,
  };
  const validRows = [
    [{ db: 'sistema_enterprise_test_disposable', usr: 'traceflow_test_disposable_app', addr: '127.0.0.1/32', port: 5432 }],
    [{ datname: 'sistema_enterprise_test_disposable', owner: 'traceflow_test_disposable_migrator', rolsuper: false, rolcreatedb: false, rolcreaterole: false, runtime_connect: true, runtime_db_create: false, runtime_temp: false, dev_connect: false, qa_connect: false, migrator_connect: true, migrator_exists: true, migrator_superuser: false, migrator_createdb: false, migrator_createrole: false, migrator_has_memberships: false, public_table_write: false, default_table_write: false, runtime_schema_create: false, has_memberships: false }],
    [{ can_read: true, can_write: false }],
    [{ marker_value: 'traceflow-qa-disposable-v1' }, { marker_value: instanceId }],
    [],
  ];
  let queryIndex = 0;
  const sequelize = { query: async () => [validRows[queryIndex++]] };
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.equal(url, 'http://127.0.0.1:4001/api/health/test-target');
    return { ok: true, json: async () => ({ success: true, data: { verified: true } }) };
  };
  t.after(() => { global.fetch = originalFetch; });

  await assertDisposableApiTarget('http://127.0.0.1:4001/api', sequelize, disposable);
  assert.equal(queryIndex, validRows.length);

  queryIndex = 0;
  global.fetch = async () => ({ ok: true, json: async () => ({ success: true, data: {} }) });
  await assert.rejects(
    () => assertDisposableApiTarget('http://127.0.0.1:4001/api', sequelize, disposable),
    /servidor API no confirmó el destino QA desechable autorizado/
  );
  assert.equal(queryIndex, validRows.length);
});
