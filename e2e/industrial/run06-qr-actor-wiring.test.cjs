'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('RUN-06 delegates QR creation to the warehouse API and approval to the v4 actor', async (t) => {
  const shared = require('./run-mix-approver.v4.cjs');
  const qrApi = require('./industrial-qr-batch-api.v1.cjs');
  const fixtureSecret = require('node:crypto').randomBytes(24).toString('hex');
  const fixture = { username: 'qa_fixture', password: fixtureSecret, role: 'ADMIN_GENERAL', userId: 17 };
  const loader = t.mock.method(shared, 'loadMixApprover', () => fixture);
  const result = { batch: { id: 1 }, tokens: [] };
  const create = t.mock.method(qrApi, 'createIndustrialQrBatch', async () => result);
  const helpers = require('./run06-visible-preparation-helpers.v1.cjs');
  assert.equal(helpers.loadMixApprover(), fixture);
  assert.equal(loader.mock.callCount(), 1);
  for (const call of loader.mock.calls) assert.equal(call.arguments[0], process.env.LOCALAPPDATA || '');
  const warehousePage = {}, processPage = {}, journal = () => {};
  assert.equal(await helpers.createQrBatchThroughApi(warehousePage, {
    qrReadPage: processPage, area: 'EXTRUSION', quantity: 1, namespace: 'TEST_ONLY_FIXTURE', label: 'mix', journal,
  }), result);
  assert.deepEqual(create.mock.calls[0].arguments[0], {
    warehousePage, processPage, area: 'EXTRUSION', quantity: 1, namespace: 'TEST_ONLY_FIXTURE', runId: 'RUN-06', label: 'mix', journal,
  });
});

test('global approval must belong to a different sealed actor', () => {
  const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
  const approver = { username: 'qa_fixture', password: require('node:crypto').randomBytes(24).toString('hex'), role: 'ADMIN_GENERAL', userId: 17 };
  assert.equal(assertSeparateApprover(approver, 18), true);
  assert.throws(() => assertSeparateApprover(approver, 17), { code: 'MIX_APPROVER_NOT_SEPARATE' });
  assert.throws(() => assertSeparateApprover({ ...approver, role: 'ADMIN_ALM' }, 18), { code: 'MIX_APPROVER_NOT_SEPARATE' });
});
