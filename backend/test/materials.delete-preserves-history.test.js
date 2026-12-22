'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('materials.delete desactiva y conserva la identidad histórica sin ejecutar destroy', async (t) => {
  const dbPath = require.resolve('../src/database/models');
  const servicePath = require.resolve('../src/modules/materials/materials.service');
  const previousDb = require.cache[dbPath];
  const previousService = require.cache[servicePath];
  const calls = { save: 0, destroy: 0, audit: [] };
  const material = {
    id: 391,
    uuid: '40000000-0000-4000-8000-000000000391',
    internal_code: 'MP-391-001',
    code: 'MP-391-001',
    name: 'Material con historial',
    is_active: true,
    deleted_at: null,
    save: async function () { calls.save += 1; },
    destroy: async function () { calls.destroy += 1; },
  };
  const fakeDb = {
    Material: { tableName: 'materials', findByPk: async () => material },
    AuditLog: { create: async (row) => { calls.audit.push(row); } },
  };

  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };
  delete require.cache[servicePath];
  t.after(() => {
    if (previousDb) require.cache[dbPath] = previousDb;
    else delete require.cache[dbPath];
    if (previousService) require.cache[servicePath] = previousService;
    else delete require.cache[servicePath];
  });

  const service = require(servicePath);
  const result = await service.deactivateMaterial({
    id: material.id,
    action: 'delete',
    reason: 'Deprecado; conservar genealogía',
    currentUser: { id: 15 },
  });

  assert.equal(calls.save, 1);
  assert.equal(calls.destroy, 0);
  assert.equal(material.is_active, false);
  assert.equal(material.deleted_at, null);
  assert.equal(result.material.id, material.id);
  assert.equal(result.material.uuid, material.uuid);
  assert.equal(calls.audit[0].action_type, 'DEACTIVATE');
  assert.equal(calls.audit[0].record_id, material.id);
});
