'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createIndustrialOrderNotificationPolicy, capturedNotificationProof } = require('./industrialOrderNotificationPolicy');

const namespace = 'TEST_ONLY:TF-RUN-01-12345678-1234-4234-8234-123456789ABC';
const env = { APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable',
  TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE: '1', TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: '42',
  TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: namespace, TRACEFLOW_TEST_ONLY_ODC_ITEMS: '1:250,2:75,3:60,4:50,5:40,6:25' };
const target = { db: 'sistema_enterprise_qa_industrial_disposable', usr: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator', addr: '127.0.0.1', port: 5432,
  marker: 'traceflow-qa-industrial-disposable-v1' };
const user = { id: 42, username: 'qa_release_extrusion', role: { code: 'SUPERVISOR_EXTRUSION' }, area: { id: 7, code: 'EXTRUSION' } };
const body = { requesting_area_id: 7, notes: `${namespace}; TEST_ONLY RUN-01 mixture inputs`,
  items: [250,75,60,50,40,25].map((quantity, index) => ({ material_id: index + 1, quantity })) };
const refuse = { code: 'TEST_ONLY_ODC_NOTIFICATION_SCOPE_INVALID' };

test('ordinary requests retain the normal path without calling the test guard', async () => {
  const prepare = createIndustrialOrderNotificationPolicy({ env: {}, verifyTarget: () => { throw Error('unexpected'); } });
  assert.equal(await prepare({ user, body }), null);
});

test('exact industrial fixture captures a deterministic recipient proof', async () => {
  const sequelize = {};
  let checked = 0;
  const prepare = createIndustrialOrderNotificationPolicy({ env, verifyTarget: async (db, config) => {
    assert.equal(db, sequelize); assert.equal(config, env); checked++; return target;
  } });
  const policy = await prepare({ sequelize, user, body });
  assert.equal(checked, 1);
  const proof = capturedNotificationProof(policy, [{ recipient_id: 9 }, { recipient_id: 2 }]);
  assert.deepEqual(proof, capturedNotificationProof(policy, [{ recipient_id: 2 }, { recipient_id: 9 }]));
  assert.equal(proof.delivery, 'CAPTURED_TEST_ONLY');
  assert.equal(proof.recipientCount, 2);
  assert.match(proof.recipientSetSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => capturedNotificationProof(policy, [{ recipient_id: null }]), refuse);
});

test('partial configuration, production, other actors and unbound notes fail before verification', async () => {
  let checked = 0;
  for (const [config, actor, request] of [
    [{ ...env, APP_ENV: 'production' }, user, body],
    [{ ...env, DB_TEST_PROFILE: 'disposable' }, user, body],
    [{ ...env, TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE: '0' }, user, body],
    [{ ...env, TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID: '' }, user, body],
    [{ ...env, TRACEFLOW_TEST_ONLY_ODC_NAMESPACE: 'TEST_ONLY' }, user, body],
    [env, { ...user, id: 43 }, body], [env, { ...user, username: 'real_user' }, body],
    [env, { ...user, role: { code: 'ADMIN_GENERAL' } }, body],
    [env, { ...user, area: { id: 8, code: 'EXTRUSION' } }, body],
    [env, user, { ...body, notes: body.notes + ' extra' }],
    [env, user, { ...body, items: body.items.slice(1) }],
    [env, user, { ...body, items: body.items.map((item, index) => index ? item : { ...item, quantity: 1 }) }],
    [{ ...env, TRACEFLOW_TEST_ONLY_ODC_ITEMS: '1:250,1:75,3:60,4:50,5:40,6:25' }, user, body],
  ]) {
    const prepare = createIndustrialOrderNotificationPolicy({ env: config, verifyTarget: async () => { checked++; return target; } });
    await assert.rejects(prepare({ user: actor, body: request }), refuse);
  }
  assert.equal(checked, 0);
});

test('wrong live identity or unavailable guard never captures', async () => {
  for (const key of Object.keys(target)) {
    const prepare = createIndustrialOrderNotificationPolicy({ env, verifyTarget: async () => ({ ...target, [key]: 'wrong' }) });
    await assert.rejects(prepare({ user, body }), refuse);
  }
  const failing = createIndustrialOrderNotificationPolicy({ env, verifyTarget: async () => { throw Error('guard failed'); } });
  await assert.rejects(failing({ user, body }), refuse);
  await assert.rejects(createIndustrialOrderNotificationPolicy({ env })({ user, body }), refuse);
});
