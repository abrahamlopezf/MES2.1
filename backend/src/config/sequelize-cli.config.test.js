'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const backendDir = path.resolve(__dirname, '../..');
const runtimeUrl = 'postgresql://traceflow_app_prod@db.example.net:5432/traceflow_prod?sslmode=verify-full';
const directMigratorUrl = 'postgresql://traceflow_prod_migrator@db.example.net:5432/traceflow_prod?sslmode=verify-full';

const loadConfig = (migratorUrl = directMigratorUrl) => spawnSync(process.execPath, [
  '-e',
  "const c=require('./src/config/sequelize-cli.config'); console.log('RESULT:'+JSON.stringify({env:c.production.use_env_variable, ssl:c.production.dialectOptions.ssl.rejectUnauthorized}))",
], {
  cwd: backendDir,
  encoding: 'utf8',
  env: {
    ...process.env,
    APP_ENV: 'production',
    NODE_ENV: 'production',
    DATABASE_URL: runtimeUrl,
    MIGRATOR_DATABASE_URL: migratorUrl,
  },
});

test('remote Sequelize CLI uses the direct, separate migrator credential with TLS verification', () => {
  const result = loadConfig();
  assert.equal(result.status, 0, result.stderr);
  const resultLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith('RESULT:'));
  assert.ok(resultLine, result.stdout);
  assert.deepEqual(JSON.parse(resultLine.slice('RESULT:'.length)), { env: 'MIGRATOR_DATABASE_URL', ssl: true });
});

test('remote Sequelize CLI rejects a pooler URL or a runtime credential for migrations', () => {
  const pooledMigrator = loadConfig('postgresql://traceflow_prod_migrator@db-pooler.example.net:5432/traceflow_prod?sslmode=verify-full');
  assert.notEqual(pooledMigrator.status, 0);
  assert.match(`${pooledMigrator.stdout}\n${pooledMigrator.stderr}`, /REMOTE_MIGRATOR_TARGET_MISMATCH/);

  const missingVerifyFull = loadConfig('postgresql://traceflow_prod_migrator@db.example.net:5432/traceflow_prod');
  assert.notEqual(missingVerifyFull.status, 0);
  assert.match(`${missingVerifyFull.stdout}\n${missingVerifyFull.stderr}`, /REMOTE_SSLMODE_VERIFY_FULL_REQUIRED/);

  const sharedCredential = loadConfig(runtimeUrl);
  assert.notEqual(sharedCredential.status, 0);
  assert.match(`${sharedCredential.stdout}\n${sharedCredential.stderr}`, /REMOTE_MIGRATOR_TARGET_MISMATCH/);
});
