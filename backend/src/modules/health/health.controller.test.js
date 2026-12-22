'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const controllerPath = require.resolve('./health.controller');
const originalLoad = Module._load;
const sequelize = {};
const guardCalls = [];
const dbGuardStub = {
  isLocalHost: (host) => ['127.0.0.1', '::1', 'localhost'].includes(host),
  verifyDisposableTestTarget: async (connection, rawEnv) => {
    guardCalls.push([connection, rawEnv.DB_TEST_PROFILE]);
    const industrial = rawEnv.DB_TEST_PROFILE === 'industrial-disposable';
    return {
      db: industrial ? 'sistema_enterprise_qa_industrial_disposable' : 'sistema_enterprise_test_disposable',
      addr: '127.0.0.1',
      port: 5432,
      usr: 'traceflow_test_disposable_app',
      owner: 'traceflow_test_disposable_migrator',
      marker: industrial ? 'traceflow-qa-industrial-disposable-v1' : 'traceflow-qa-disposable-v1',
    };
  },
};

Module._load = function loadHealthDependencies(request, parent, isMain) {
  if (parent?.filename === controllerPath) {
    if (request === '../../config/database') return { sequelize };
    if (request === '../../config/dbGuard') return dbGuardStub;
    if (request === './health.service') return { getHealthStatus: () => ({ status: 'OK' }) };
    if (request === '../../shared/responses/apiResponse') {
      return { successResponse: (res, message, data) => res.status(200).json({ message, data }) };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

let controller;
try {
  controller = require(controllerPath);
} finally {
  Module._load = originalLoad;
}

function responseStub() {
  return {
    statusCode: undefined,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
  };
}

async function runTargetCheck(profile, remoteAddress = '127.0.0.1', appEnv = 'test') {
  const previous = {
    APP_ENV: process.env.APP_ENV,
    DB_TEST_PROFILE: process.env.DB_TEST_PROFILE,
    DB_TEST_INSTANCE_ID: process.env.DB_TEST_INSTANCE_ID,
  };
  process.env.APP_ENV = appEnv;
  process.env.DB_TEST_PROFILE = profile;
  process.env.DB_TEST_INSTANCE_ID = 'a7c185ec-d14f-4a8d-970b-6ba15412c2d1';
  const res = responseStub();
  let forwarded;
  try {
    await controller.checkDisposableTestTarget({ socket: { remoteAddress } }, res, (error) => { forwarded = error; });
  } finally {
    if (previous.APP_ENV === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = previous.APP_ENV;
    if (previous.DB_TEST_PROFILE === undefined) delete process.env.DB_TEST_PROFILE;
    else process.env.DB_TEST_PROFILE = previous.DB_TEST_PROFILE;
    if (previous.DB_TEST_INSTANCE_ID === undefined) delete process.env.DB_TEST_INSTANCE_ID;
    else process.env.DB_TEST_INSTANCE_ID = previous.DB_TEST_INSTANCE_ID;
  }
  return { res, forwarded };
}

test('local health target keeps disposable access and verifies the active target', async () => {
  guardCalls.length = 0;
  const { res, forwarded } = await runTargetCheck('disposable');
  assert.equal(forwarded, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(guardCalls.length, 1);
  assert.strictEqual(guardCalls[0][0], sequelize);
  assert.equal(guardCalls[0][1], 'disposable');
  assert.deepEqual(res.body.data, {
    verified: true,
    profile: 'disposable',
    database: 'sistema_enterprise_test_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-disposable-v1',
    instanceId: 'a7c185ec-d14f-4a8d-970b-6ba15412c2d1',
  }, 'the response must report complete non-secret identity rather than verified=true alone');
});

test('local health target accepts industrial-disposable and invokes the same strict guard', async () => {
  guardCalls.length = 0;
  const { res, forwarded } = await runTargetCheck('industrial-disposable');
  assert.equal(forwarded, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(guardCalls.length, 1);
  assert.strictEqual(guardCalls[0][0], sequelize);
  assert.equal(guardCalls[0][1], 'industrial-disposable');
  assert.deepEqual(res.body.data, {
    verified: true,
    profile: 'industrial-disposable',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: 'a7c185ec-d14f-4a8d-970b-6ba15412c2d1',
  });
});

test('health target remains hidden outside test profiles and loopback', async () => {
  for (const options of [
    { profile: 'permanent' },
    { profile: 'industrial-disposable', remoteAddress: '192.0.2.10' },
    { profile: 'industrial-disposable', appEnv: 'production' },
  ]) {
    guardCalls.length = 0;
    const { res, forwarded } = await runTargetCheck(options.profile, options.remoteAddress || '127.0.0.1', options.appEnv || 'test');
    assert.equal(res.statusCode, 404);
    assert.equal(forwarded, undefined);
    assert.equal(guardCalls.length, 0);
  }
});
