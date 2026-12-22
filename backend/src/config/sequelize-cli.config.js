'use strict';

process.env.TZ = process.env.TZ || 'America/Mexico_City';
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();
if (process.env.DB_TEST_PROFILE === 'disposable') {
  dotenv.config({ path: path.resolve(__dirname, '../../.env.disposable.local'), override: true });
}

const { validateAndResolveDbConfig, assertSequelizeCliProfile, parseDatabaseUrlSafe, requireVerifyFull, EnvironmentGuardError } = require('./dbGuard');

const common = {
  dialect: 'postgres',
  timezone: 'America/Mexico_City',
  migrationStorageTableName: 'sequelize_meta',
  seederStorage: 'sequelize',
  seederStorageTableName: 'sequelize_data',
};

const currentValidation = validateAndResolveDbConfig(process.env);
const explicitCliEnv = process.argv.find((arg) => arg.startsWith('--env='))?.slice('--env='.length)
  || (process.argv.includes('--env') ? process.argv[process.argv.indexOf('--env') + 1] : null);
const cliEnvironment = explicitCliEnv || process.env.NODE_ENV || 'development';
assertSequelizeCliProfile(cliEnvironment, currentValidation);
if (currentValidation.appEnv === 'test' && !['disposable', 'industrial-disposable'].includes(process.env.DB_TEST_PROFILE)) {
  throw new EnvironmentGuardError(
    'SEQUELIZE_CLI_PERMANENT_QA_BLOCKED',
    'Sequelize CLI requiere la base desechable para cualquier operación con APP_ENV=test.'
  );
}

function getMigratorCredentials(appEnv) {
  if (appEnv === 'local' || appEnv === 'test') {
    dotenv.config({ path: path.resolve(__dirname, '../../.env.migrator.local') });
  }

  const prefix = appEnv === 'test'
    ? (process.env.DB_TEST_PROFILE === 'industrial-disposable'
      ? 'TRACEFLOW_INDUSTRIAL_DISPOSABLE_MIGRATOR'
      : process.env.DB_TEST_PROFILE === 'disposable' ? 'TRACEFLOW_DISPOSABLE_MIGRATOR' : 'TRACEFLOW_QA_MIGRATOR')
    : 'TRACEFLOW_DEV_MIGRATOR';
  const username = process.env[`${prefix}_USER`]?.trim();
  const password = process.env[`${prefix}_PASSWORD`];
  if (!username || !password) {
    throw new EnvironmentGuardError(
      'MISSING_MIGRATOR_CREDENTIALS',
      `Se requieren ${prefix}_USER y ${prefix}_PASSWORD para ejecutar migraciones en APP_ENV='${appEnv}'.`
    );
  }
  if (appEnv === 'test' && process.env.DB_TEST_PROFILE === 'industrial-disposable' &&
      username !== 'traceflow_test_disposable_migrator') {
    throw new EnvironmentGuardError('INDUSTRIAL_MIGRATOR_ROLE_REQUIRED',
      'El perfil industrial desechable requiere TRACEFLOW_INDUSTRIAL_DISPOSABLE_MIGRATOR_USER con el rol migrador autorizado.');
  }
  return { username, password };
}

const remoteConfig = () => {
  const runtimeUrl = process.env.DATABASE_URL;
  const migratorUrl = process.env.MIGRATOR_DATABASE_URL;
  if (!runtimeUrl || !migratorUrl) {
    throw new EnvironmentGuardError(
      'REMOTE_MIGRATOR_URL_REQUIRED',
      'Las migraciones remotas requieren DATABASE_URL runtime y MIGRATOR_DATABASE_URL directo, con credenciales independientes.'
    );
  }

  const runtime = parseDatabaseUrlSafe(runtimeUrl, 'DATABASE_URL');
  const migrator = parseDatabaseUrlSafe(migratorUrl, 'MIGRATOR_DATABASE_URL');
  requireVerifyFull(runtime, 'DATABASE_URL');
  requireVerifyFull(migrator, 'MIGRATOR_DATABASE_URL');
  const runtimeParsed = new URL(runtimeUrl);
  const migratorParsed = new URL(migratorUrl);
  const projectHost = (host) => host.toLowerCase().replace(/-pooler(?=\.)/, '');
  if (migratorParsed.hostname.toLowerCase().includes('-pooler.') ||
      runtime.database !== migrator.database ||
      projectHost(runtime.hostname) !== projectHost(migrator.hostname) ||
      !runtimeParsed.username || !migratorParsed.username || runtimeParsed.username === migratorParsed.username) {
    throw new EnvironmentGuardError(
      'REMOTE_MIGRATOR_TARGET_MISMATCH',
      'MIGRATOR_DATABASE_URL debe usar conexión directa y usuario separado en el mismo proyecto/base que DATABASE_URL.'
    );
  }

  return {
    use_env_variable: 'MIGRATOR_DATABASE_URL',
    dialect: 'postgres',
    dialectOptions: {
      ssl: { require: true, rejectUnauthorized: true },
    },
    logging: false,
    ...common,
  };
};

const localMigrationConfig = () => {
  const credentials = getMigratorCredentials(currentValidation.appEnv);
  return {
    username: credentials.username,
    password: credentials.password,
    database: currentValidation.name,
    host: currentValidation.host,
    port: currentValidation.port,
    logging: false,
    ...common,
  };
};

const localConfig = currentValidation.isRemoteEnv ? remoteConfig() : localMigrationConfig();
const unavailableRemoteProfile = Object.freeze({});

module.exports = {
  local: localConfig,
  development: localConfig,
  test: localConfig,
  uat: currentValidation.appEnv === 'uat' ? localConfig : unavailableRemoteProfile,
  production: currentValidation.appEnv === 'production' ? localConfig : unavailableRemoteProfile,
};
