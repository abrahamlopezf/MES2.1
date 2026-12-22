'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertReadyFixturePlan, executeAfterIndustrialPreflight } = require('./industrial-scenario-execution-gate.v1.cjs');
const { FORMAT, VERSION } = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const readyPlan = Object.freeze({
  format: FORMAT,
  formatVersion: VERSION,
  runId: 'RUN-11',
  executionKey: 'EXEC-GATE',
  fixtureId: 'TF-RUN-11-EXEC-GATE',
  namespace: 'TEST_ONLY:TF-RUN-11-EXEC-GATE',
  testOnly: true,
  fixturePersisted: false,
  fixtureValues: { testOnly: true },
  mode: 'PLAN_ONLY',
  databaseWrites: false,
  status: 'READY_FOR_TARGET_PREFLIGHT',
  blockers: [],
});

const authorizedTarget = {
  status: 200,
  body: { data: {
    verified: true,
    profile: 'industrial-disposable',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: INSTANCE_ID,
  } },
};

test('execution gate rejects blocked plans before preflight, health lookup, or operation', async () => {
  let preflightCalled = false;
  let targetCalled = false;
  let fixtureCalled = false;
  let operationCalled = false;
  const plan = { ...readyPlan, status: 'BLOCKED', blockers: ['missing approved fixture'] };
  await assert.rejects(() => executeAfterIndustrialPreflight({
    plan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => { preflightCalled = true; },
    getTargetResponse: async () => { targetCalled = true; return authorizedTarget; },
    verifyFixture: async () => { fixtureCalled = true; return { verified: true, testOnly: true, fixtureId: readyPlan.fixtureId, namespace: readyPlan.namespace }; },
    execute: async () => { operationCalled = true; },
  }), { code: 'FIXTURE_PLAN_BLOCKED' });
  assert.equal(preflightCalled, false);
  assert.equal(targetCalled, false);
  assert.equal(fixtureCalled, false);
  assert.equal(operationCalled, false);
});

test('preflight failure prevents all live lookups and operation callbacks', async () => {
  let targetCalled = false;
  let fixtureCalled = false;
  let operationCalled = false;
  await assert.rejects(() => executeAfterIndustrialPreflight({
    plan: readyPlan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => { throw new Error('sealed read-only preflight failed'); },
    getTargetResponse: async () => { targetCalled = true; return authorizedTarget; },
    verifyFixture: async () => { fixtureCalled = true; return { verified: true, testOnly: true, fixtureId: readyPlan.fixtureId, namespace: readyPlan.namespace }; },
    execute: async () => { operationCalled = true; },
  }), /sealed read-only preflight failed/);
  assert.equal(targetCalled, false);
  assert.equal(fixtureCalled, false);
  assert.equal(operationCalled, false);
});

test('a nonindustrial target is rejected before the operation callback', async () => {
  let operationCalled = false;
  let fixtureCalled = false;
  const otherTarget = {
    ...authorizedTarget,
    body: { data: { ...authorizedTarget.body.data, database: 'sistema_enterprise_test_disposable' } },
  };
  await assert.rejects(() => executeAfterIndustrialPreflight({
    plan: readyPlan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => {},
    getTargetResponse: async () => otherTarget,
    verifyFixture: async () => { fixtureCalled = true; return { verified: true, testOnly: true, fixtureId: readyPlan.fixtureId }; },
    execute: async () => { operationCalled = true; },
  }), /target identity mismatch/i);
  assert.equal(fixtureCalled, false);
  assert.equal(operationCalled, false);
});

test('fixture readback must prove the exact TEST_ONLY namespace before execution', async () => {
  let operationCalled = false;
  await assert.rejects(() => executeAfterIndustrialPreflight({
    plan: readyPlan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => {},
    getTargetResponse: async () => authorizedTarget,
    verifyFixture: async () => ({ verified: true, testOnly: true, fixtureId: 'TF-RUN-11-OTHER', namespace: readyPlan.namespace }),
    execute: async () => { operationCalled = true; },
  }), { code: 'FIXTURE_READBACK_UNVERIFIED' });
  assert.equal(operationCalled, false);
});

test('the exact protected target reaches the injected operation only after the preflight passes', async () => {
  const order = [];
  const fixtureProof = { verified: true, testOnly: true, fixtureId: readyPlan.fixtureId, namespace: readyPlan.namespace };
  const result = await executeAfterIndustrialPreflight({
    plan: readyPlan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => { order.push('readonly-preflight'); },
    getTargetResponse: async () => { order.push('health-target'); return authorizedTarget; },
    verifyFixture: async (plan, target) => {
      order.push('readonly-fixture');
      assert.equal(plan.fixtureId, fixtureProof.fixtureId);
      assert.equal(target.database, 'sistema_enterprise_qa_industrial_disposable');
      return fixtureProof;
    },
    execute: async ({ plan, target, fixtureProof: observedProof, preflightCompleted }) => {
      order.push('operation');
      assert.equal(plan.fixtureId, 'TF-RUN-11-EXEC-GATE');
      assert.equal(target.database, 'sistema_enterprise_qa_industrial_disposable');
      assert.equal(observedProof, fixtureProof);
      assert.equal(preflightCompleted, true);
      return 'executed by test double';
    },
  });
  assert.deepEqual(order, ['readonly-preflight', 'health-target', 'readonly-fixture', 'operation']);
  assert.equal(result, 'executed by test double');
});

test('fixture plan validation rejects a namespace that is not bound to its execution key', () => {
  assert.throws(() => assertReadyFixturePlan({ ...readyPlan, namespace: 'TEST_ONLY:TF-RUN-11-OTHER' }), {
    code: 'FIXTURE_NAMESPACE_MISMATCH',
  });
});

test('fixture readback must bind both fixture ID and namespace to the plan', async () => {
  let operationCalled = false;
  await assert.rejects(() => executeAfterIndustrialPreflight({
    plan: readyPlan,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => {},
    getTargetResponse: async () => authorizedTarget,
    verifyFixture: async () => ({
      verified: true,
      testOnly: true,
      fixtureId: readyPlan.fixtureId,
      namespace: 'TEST_ONLY:TF-RUN-11-OTHER',
    }),
    execute: async () => { operationCalled = true; },
  }), { code: 'FIXTURE_READBACK_UNVERIFIED' });
  assert.equal(operationCalled, false);
});
