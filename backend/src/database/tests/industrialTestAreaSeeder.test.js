'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const seeder = require('../seeders/20261212150000-seed-industrial-test-areas');

test('industrial area fixture is TEST_ONLY and retains one legacy Liner/Globo process identity', () => {
  const { AREAS } = seeder.__test;
  assert.equal(AREAS.length, 7);
  assert.deepEqual(AREAS.filter(([, code]) => code === 'GLOBO').length, 1);
  assert.equal(AREAS.some(([, code]) => code === 'LINER'), false);
  assert.equal(AREAS.some(([, code]) => code === 'LINER_GLOBO'), false);
});

test('industrial area seeder rejects wrong profile before issuing queries', async () => {
  const previous = { APP_ENV: process.env.APP_ENV, DB_TEST_PROFILE: process.env.DB_TEST_PROFILE };
  process.env.APP_ENV = 'test';
  process.env.DB_TEST_PROFILE = 'disposable';
  let queried = false;
  try {
    await assert.rejects(() => seeder.up({ sequelize: { query: async () => { queried = true; throw new Error('unexpected query'); } } }), /exact industrial QA migrator identity/);
    assert.equal(queried, false);
  } finally {
    if (previous.APP_ENV === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = previous.APP_ENV;
    if (previous.DB_TEST_PROFILE === undefined) delete process.env.DB_TEST_PROFILE; else process.env.DB_TEST_PROFILE = previous.DB_TEST_PROFILE;
  }
});
