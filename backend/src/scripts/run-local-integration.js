'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '../..');
const projectEnv = dotenv.parse(fs.readFileSync(path.join(ROOT, '.env')));
const mutationFlags = [
  'RUN_WAREHOUSE_RUN02_RUN10_LOCAL',
  'RUN_CORTE_LAMINADO_LOCAL_INTEGRATION',
  'RUN_EXTRUSION_PP_PACKAGE_INTEGRATION',
  'RUN_EXTRUSION_LOCAL_INTEGRATION',
  'RUN_EXTRUSION_SHIFT_HANDOFF_LOCAL',
  'RUN_EXTRUSION_TRANSFER_LOCAL',
  'RUN_TELARES_LOCAL_E2E',
];
const mutating = mutationFlags.some((flag) => process.env[flag] === '1');

for (const key of ['DATABASE_URL', 'REMOTE_DATABASE_URL', 'NEON_DATABASE_URL', 'POSTGRES_URL']) {
  const value = projectEnv[key] || process.env[key];
  if (value && !/^(postgres|postgresql):\/\/(?:[^@/]+@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(value)) {
    throw new Error(`Pruebas de integración detenidas: ${key} no debe apuntar a una base remota.`);
  }
}

if (mutating) {
  const disposablePath = path.join(ROOT, '.env.disposable.local');
  if (!fs.existsSync(disposablePath)) {
    throw new Error('Pruebas mutantes detenidas: configura backend/.env.disposable.local a partir de .env.disposable.local.example.');
  }
  const disposableEnv = dotenv.parse(fs.readFileSync(disposablePath));
  Object.assign(process.env, disposableEnv);
  process.env.APP_ENV = 'test';
  process.env.NODE_ENV = 'test';
  process.env.DB_TEST_PROFILE = 'disposable';
  process.env.DB_TEST_NAME = 'sistema_enterprise_test_disposable';
  process.env.DB_NAME = 'sistema_enterprise_test_disposable';
  process.env.DB_TEST_USER = 'traceflow_test_disposable_app';
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = '5432';
  process.env.ODC_TEST_DATABASE = 'sistema_enterprise_test_disposable';
  process.env.TELARES_TEST_DATABASE = 'sistema_enterprise_test_disposable';

  const { sequelize } = require('../config/database');
  const { verifyDisposableTestTarget } = require('../config/dbGuard');
  try {
    sequelize.authenticate()
      .then(() => verifyDisposableTestTarget(sequelize, process.env))
      .then(() => runTests())
      .catch((error) => {
        console.error(`Pruebas de integración detenidas por la guarda QA: ${error.message}`);
        process.exitCode = 1;
      })
      .finally(() => sequelize.close());
  } catch (error) {
    console.error(`Pruebas de integración detenidas por la guarda QA: ${error.message}`);
    process.exitCode = 1;
  }
} else {
  runTests();
}

function runTests() {
  const testFiles = fs.readdirSync(path.join(ROOT, 'test'))
    .filter((name) => name.endsWith('.local.integration.test.js'))
    .sort()
    .map((name) => path.join('test', name));
  if (!testFiles.length) throw new Error('No se encontraron pruebas locales de integración.');

  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...testFiles], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, APP_ENV: 'test', NODE_ENV: 'test' },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
