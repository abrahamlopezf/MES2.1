'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TARGET_IDENTITY,
  parseAuthorizedIndustrialEnv,
  assertIndustrialTargetResponse,
} = require('./industrial-target-preflight.cjs');

const instanceId = '123e4567-e89b-42d3-a456-426614174000';

function response(overrides = {}) {
  return {
    success: true,
    data: {
      verified: true,
      profile: TARGET_IDENTITY.profile,
      database: TARGET_IDENTITY.database,
      host: TARGET_IDENTITY.host,
      port: TARGET_IDENTITY.port,
      runtimeRole: TARGET_IDENTITY.runtimeRole,
      owner: TARGET_IDENTITY.owner,
      marker: TARGET_IDENTITY.marker,
      instanceId,
      ...overrides,
    },
  };
}

test('authorized industrial identity passes only with the expected instance UUID', () => {
  const actual = assertIndustrialTargetResponse(200, response(), instanceId);
  assert.equal(actual.database, TARGET_IDENTITY.database);
  assert.equal(actual.instanceId, instanceId);
});

test('verified target response with missing identity fails closed', () => {
  assert.throws(
    () => assertIndustrialTargetResponse(200, { data: { verified: true } }, instanceId),
    /complete non-secret identity/
  );
});

test('identity mismatches block before an E2E write', () => {
  for (const field of ['profile', 'database', 'host', 'port', 'runtimeRole', 'owner', 'marker', 'instanceId']) {
    assert.throws(
      () => assertIndustrialTargetResponse(200, response({ [field]: 'wrong-target' }), instanceId),
      /identity mismatch/
    );
  }
});

test('protected configuration parser ignores non-whitelisted prior DB and UUID fields', () => {
  const parsed = parseAuthorizedIndustrialEnv([
    'APP_ENV=test',
    'DB_TEST_PROFILE=industrial-disposable',
    'DB_TEST_NAME=sistema_enterprise_qa_industrial_disposable',
    'DB_TEST_HOST=127.0.0.1',
    'DB_TEST_PORT=5432',
    'DB_TEST_USER=traceflow_test_disposable_app',
    `DB_TEST_INSTANCE_ID=${instanceId}`,
    'TRACEFLOW_DISPOSABLE_MIGRATOR_USER=traceflow_test_disposable_migrator',
    'DATABASE_URL=ignored',
    'DB_NAME=ignored',
    'UUID=ignored',
  ].join('\n'), [
    'APP_ENV',
    'DB_TEST_PROFILE',
    'DB_TEST_NAME',
    'DB_TEST_HOST',
    'DB_TEST_PORT',
    'DB_TEST_USER',
    'DB_TEST_INSTANCE_ID',
    'TRACEFLOW_DISPOSABLE_MIGRATOR_USER',
  ]);

  assert.equal(parsed.DB_TEST_NAME, TARGET_IDENTITY.database);
  assert.equal(parsed.DB_TEST_INSTANCE_ID, instanceId);
  assert.equal(Object.hasOwn(parsed, 'DATABASE_URL'), false);
  assert.equal(Object.hasOwn(parsed, 'UUID'), false);
});
