'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Role, User, sequelize } = require('../src/database/models');
const { assertAreaResponsibleCanBeRemoved } = require('../src/modules/users/users.service');

const supervisorRole = {
  id: 12,
  code: 'SUPERVISOR_EXTRUSION',
  area_id: 2,
  area: { id: 2, code: 'EXTRUSION' },
};

async function withMocks({ activeCount, run }) {
  const originalFindAll = Role.findAll;
  const originalCount = User.count;
  const originalQuery = sequelize.query;
  const events = [];
  Role.findAll = async (options) => {
    events.push({ kind: 'roles', options });
    return [{ id: 12 }];
  };
  User.count = async (options) => {
    events.push({ kind: 'count', options });
    return activeCount;
  };
  sequelize.query = async (sql, options) => {
    events.push({ kind: 'lock', sql, options });
    return [[], {}];
  };
  try {
    return await run(events);
  } finally {
    Role.findAll = originalFindAll;
    User.count = originalCount;
    sequelize.query = originalQuery;
  }
}

test('refuses removing the final active area supervisor after taking the area transaction lock', async () => {
  const transaction = { id: 'user-area-responsibility-test' };
  await withMocks({ activeCount: 1, run: async (events) => {
    await assert.rejects(
      assertAreaResponsibleCanBeRemoved(supervisorRole, transaction),
      (error) => error.statusCode === 409,
    );
    assert.deepEqual(events.map(({ kind }) => kind), ['lock', 'roles', 'count']);
    assert.match(events[0].sql, /pg_advisory_xact_lock/);
    assert.equal(events[0].options.transaction, transaction);
    assert.equal(events[1].options.where.is_active, true);
    assert.equal(events[2].options.where.is_active, true);
  } });
});

test('allows a responsible user change when another active area supervisor remains', async () => {
  const transaction = { id: 'user-area-responsibility-test' };
  await withMocks({ activeCount: 2, run: async (events) => {
    await assert.doesNotReject(assertAreaResponsibleCanBeRemoved(supervisorRole, transaction));
    assert.deepEqual(events.map(({ kind }) => kind), ['lock', 'roles', 'count']);
  } });
});
