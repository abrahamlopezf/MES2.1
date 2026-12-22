'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const useCasePath = require.resolve('./useCases/receiveMaterial.useCase');
const useCase = { execute: async () => ({}) };
require.cache[useCasePath] = { id: useCasePath, filename: useCasePath, loaded: true, exports: useCase };
const controller = require('./reception.controller');
const { ReceiveMaterialSchema } = require('./dto/reception.dto');

test('industrial reception errors retain safe diagnostics and hide database details', async (t) => {
  const previous = process.env.DB_TEST_PROFILE;
  process.env.DB_TEST_PROFILE = 'industrial-disposable';
  t.after(() => {
    if (previous === undefined) delete process.env.DB_TEST_PROFILE;
    else process.env.DB_TEST_PROFILE = previous;
  });
  const parsed = ReceiveMaterialSchema.safeParse({});
  assert.equal(parsed.success, false);
  t.mock.method(ReceiveMaterialSchema, 'safeParse', () => ({ success: true, data: {} }));
  t.mock.method(useCase, 'execute', async () => {
    throw Object.assign(new Error('private SQL values'), { name: 'SequelizeDatabaseError',
      parent: { code: '42501', message: 'permission denied for table inventory_movements' },
      sql: 'INSERT INTO inventory_movements VALUES (private)' });
  });
  const logs = [];
  t.mock.method(console, 'error', (value) => logs.push(value));
  const response = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await controller.receiveMaterial({ body: {}, user: { id: 1 }, method: 'POST', path: '/' }, response);
  assert.equal(response.code, 500);
  assert.equal(response.body.error, undefined);
  const diagnostic = JSON.parse(logs[0]);
  assert.equal(diagnostic.databaseCode, '42501');
  assert.equal(diagnostic.databaseObject, 'inventory_movements');
  assert.equal(diagnostic.statementKind, 'INSERT');
  assert.doesNotMatch(logs[0], /private SQL|VALUES/);
});
