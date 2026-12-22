'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const {
  TARGET_IDENTITY,
  parseAuthorizedIndustrialEnv,
  assertIndustrialTargetResponse,
} = require('../industrial/industrial-target-preflight.cjs');

const instanceId = '10000000-0000-4000-8000-000000000001';

function protectedConfig() {
  return [
    'APP_ENV=test',
    'DB_TEST_PROFILE=industrial-disposable',
    `DB_TEST_NAME=${TARGET_IDENTITY.database}`,
    `DB_TEST_HOST=${TARGET_IDENTITY.host}`,
    `DB_TEST_PORT=${TARGET_IDENTITY.port}`,
    `DB_TEST_USER=${TARGET_IDENTITY.runtimeRole}`,
    `DB_TEST_INSTANCE_ID=${instanceId}`,
    `DB_TEST_PASSWORD=${crypto.randomBytes(24).toString('base64url')}`,
    `TRACEFLOW_DISPOSABLE_MIGRATOR_USER=${TARGET_IDENTITY.owner}`,
    `TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD=${crypto.randomBytes(24).toString('base64url')}`,
  ].join('\n');
}

function targetBody(overrides = {}) {
  return {
    success: true,
    data: {
      verified: true,
      ...TARGET_IDENTITY,
      instanceId,
      ...overrides,
    },
  };
}

test('provisioning preflight accepts only complete industrial QA config without exposing values', () => {
  const parsed = parseAuthorizedIndustrialEnv(protectedConfig());
  assert.equal(parsed.APP_ENV, 'test');
  assert.equal(parsed.DB_TEST_PROFILE, TARGET_IDENTITY.profile);
  assert.equal(parsed.DB_TEST_NAME, TARGET_IDENTITY.database);
  assert.equal(parsed.DB_TEST_INSTANCE_ID, instanceId);
  assert.equal(parsed.TRACEFLOW_DISPOSABLE_MIGRATOR_USER, TARGET_IDENTITY.owner);
  assert.equal(typeof parsed.DB_TEST_PASSWORD, 'string');
  assert.equal(typeof parsed.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD, 'string');
});

test('provisioning preflight refuses duplicate, incomplete, or malformed protected config', () => {
  assert.throws(() => parseAuthorizedIndustrialEnv(`${protectedConfig()}\nAPP_ENV=test`), /duplicate APP_ENV/);
  assert.throws(() => parseAuthorizedIndustrialEnv('APP_ENV=test'), /missing authorized values/);
  assert.throws(() => parseAuthorizedIndustrialEnv(protectedConfig().replace(instanceId, 'invalid')), /instance ID .* invalid/);
});

test('provisioning E2E target gate accepts the exact protected industrial instance', () => {
  assert.deepEqual(assertIndustrialTargetResponse(200, targetBody(), instanceId), {
    ...TARGET_IDENTITY,
    instanceId,
  });
});

test('provisioning E2E target gate fails closed on status, incomplete identity, or any target mismatch', () => {
  assert.throws(() => assertIndustrialTargetResponse(404, targetBody(), instanceId), /HTTP 404/);
  assert.throws(() => assertIndustrialTargetResponse(200, { success: true, data: { verified: false } }, instanceId), /verified target identity/);
  for (const field of Object.keys(TARGET_IDENTITY)) {
    assert.throws(() => assertIndustrialTargetResponse(200, targetBody({ [field]: 'wrong-target' }), instanceId), /identity mismatch/);
  }
  assert.throws(() => assertIndustrialTargetResponse(200, targetBody(), 'invalid'), /Expected industrial QA instance ID is invalid/);
});
