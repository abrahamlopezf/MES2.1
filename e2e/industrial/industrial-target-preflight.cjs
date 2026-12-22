'use strict';

const fs = require('node:fs');
const path = require('node:path');

const INDUSTRIAL_ENV_KEYS = Object.freeze([
  'APP_ENV',
  'DB_TEST_PROFILE',
  'DB_TEST_NAME',
  'DB_TEST_HOST',
  'DB_TEST_PORT',
  'DB_TEST_USER',
  'DB_TEST_INSTANCE_ID',
  'DB_TEST_PASSWORD',
  'TRACEFLOW_DISPOSABLE_MIGRATOR_USER',
  'TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD',
]);

const REQUIRED_INDUSTRIAL_ENV_KEYS = INDUSTRIAL_ENV_KEYS;
const TARGET_IDENTITY = Object.freeze({
  profile: 'industrial-disposable',
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  runtimeRole: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-industrial-disposable-v1',
});
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function parseAuthorizedIndustrialEnv(contents, keys = INDUSTRIAL_ENV_KEYS) {
  const allowed = new Set(keys);
  const values = Object.create(null);
  const lines = String(contents).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || !allowed.has(match[1])) continue;
    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      throw new Error(`Industrial QA protected configuration contains a duplicate ${key} entry.`);
    }
    let value = match[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (!value.trim()) throw new Error(`Industrial QA protected configuration is missing a value for ${key}.`);
    values[key] = value;
  }
  const missing = keys.filter((key) => !values[key]);
  if (missing.length) throw new Error(`Industrial QA protected configuration is missing authorized values: ${missing.join(', ')}.`);
  if (!UUID_PATTERN.test(values.DB_TEST_INSTANCE_ID)) throw new Error('Industrial QA instance ID in protected configuration is invalid.');
  return values;
}

function readIndustrialQaEnv(localAppData = process.env.LOCALAPPDATA) {
  return parseAuthorizedIndustrialEnv(readProtectedConfigText(localAppData));
}

function readIndustrialExpectedInstanceId(localAppData = process.env.LOCALAPPDATA) {
  const values = parseAuthorizedIndustrialEnv(readProtectedConfigText(localAppData), ['DB_TEST_INSTANCE_ID']);
  if (!UUID_PATTERN.test(values.DB_TEST_INSTANCE_ID)) throw new Error('Industrial QA instance ID in protected configuration is invalid.');
  return values.DB_TEST_INSTANCE_ID;
}

function readProtectedConfigText(localAppData) {
  if (!localAppData) throw new Error('LOCALAPPDATA is required to locate the protected industrial QA configuration.');
  const filePath = path.join(localAppData, 'TraceFlow', 'qa-industrial', 'industrial-admin.env');
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error('The protected industrial QA configuration could not be read.');
  }
}

function assertIndustrialTargetResponse(status, body, expectedInstanceId) {
  if (status !== 200) throw new Error(`Industrial QA target identity request returned HTTP ${status}.`);
  const data = body?.data;
  if (!data || data.verified !== true) throw new Error('Industrial QA target did not return a verified target identity.');
  const observed = {
    profile: data.profile,
    database: data.database,
    host: data.host,
    port: Number(data.port),
    runtimeRole: data.runtimeRole,
    owner: data.owner,
    marker: data.marker,
    instanceId: data.instanceId,
  };
  if (Object.values(observed).some((value) => value === undefined || value === null || value === '')) {
    throw new Error('Industrial QA target returned verified=true without its complete non-secret identity.');
  }
  if (!UUID_PATTERN.test(String(expectedInstanceId || ''))) throw new Error('Expected industrial QA instance ID is invalid.');
  const expected = { ...TARGET_IDENTITY, instanceId: expectedInstanceId };
  const mismatches = Object.keys(expected).filter((key) => observed[key] !== expected[key]);
  if (mismatches.length) throw new Error(`Industrial QA target identity mismatch: ${mismatches.join(', ')}.`);
  return observed;
}

module.exports = {
  INDUSTRIAL_ENV_KEYS,
  TARGET_IDENTITY,
  parseAuthorizedIndustrialEnv,
  readIndustrialQaEnv,
  readIndustrialExpectedInstanceId,
  assertIndustrialTargetResponse,
};
