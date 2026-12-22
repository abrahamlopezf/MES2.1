'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RESERVED_USERNAME, canUseIndustrialApprover } = require('../src/modules/auth/industrialApproverIsolation');
const { SAFE_TABLES, hasTestOnlyMarker, filterExcludedRoleReferences, isSyntheticAccount } = require('../src/scripts/exportMasterDataReadOnly');

const user = { username: RESERVED_USERNAME };
const config = { appEnv: 'test', db: { name: 'sistema_enterprise_qa_industrial_disposable', host: '127.0.0.1', port: 5432, user: 'traceflow_test_disposable_app' } };
const profile = { DB_TEST_PROFILE: 'industrial-disposable', DB_TEST_INSTANCE_ID: '00000000-0000-4000-8000-000000000017' };

test('reserved global approver is confined to exact industrial QA profile', () => {
  assert.equal(canUseIndustrialApprover(user, config, profile), true);
  for (const appEnv of ['local', 'uat', 'production']) assert.equal(canUseIndustrialApprover(user, { ...config, appEnv }, profile), false);
  for (const db of [{ name: 'sistema_enterprise_test' }, { host: 'remote.example' }, { port: 5433 }, { user: 'another_role' }]) {
    assert.equal(canUseIndustrialApprover(user, { ...config, db: { ...config.db, ...db } }, profile), false);
  }
  assert.equal(canUseIndustrialApprover(user, config, { ...profile, DB_TEST_PROFILE: 'disposable' }), false);
  assert.equal(canUseIndustrialApprover(user, config, { ...profile, DB_TEST_INSTANCE_ID: '' }), false);
  assert.equal(canUseIndustrialApprover({ username: 'ordinary_user' }, { appEnv: 'production' }, {}), true);
});

test('catalog export omits the marked role and any dangling permission links', () => {
  assert.ok(SAFE_TABLES.roles.includes('description'));
  const roles = [{ id: 1, code: 'ADMIN_GENERAL', description: 'TEST_ONLY: synthetic' }, { id: 2, code: 'OPERATOR' }];
  const visible = roles.filter((role) => !hasTestOnlyMarker(role));
  assert.deepEqual(visible.map((role) => role.id), [2]);
  assert.deepEqual(filterExcludedRoleReferences({ roles: visible, role_permissions: [{ role_id: 1 }, { role_id: 2 }] }).role_permissions, [{ role_id: 2 }]);
  assert.equal(isSyntheticAccount(user), true);
});
