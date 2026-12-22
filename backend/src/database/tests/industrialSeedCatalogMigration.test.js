'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../migrations/20261028190000-seed-extrusion-catalog-formulas');
const ptiMigration = require('../migrations/20261028200000-align-extrusion-pti-with-customer-catalog');

test('catalog seed migration skips only the synthetic industrial disposable profile', () => {
  const shouldSkip = migration.__test.shouldSkipIndustrialCatalogSeed;
  assert.equal(shouldSkip({ APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' }), true);
  assert.equal(shouldSkip({ APP_ENV: 'test', DB_TEST_PROFILE: 'disposable' }), false);
  assert.equal(shouldSkip({ APP_ENV: 'production', DB_TEST_PROFILE: 'industrial-disposable' }), false);
  assert.equal(shouldSkip({ APP_ENV: 'local', DB_TEST_PROFILE: 'industrial-disposable' }), false);
  const shouldSkipPti = ptiMigration.__test.shouldSkipIndustrialPtiCatalogReconciliation;
  assert.equal(shouldSkipPti({ APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' }), true);
  assert.equal(shouldSkipPti({ APP_ENV: 'test', DB_TEST_PROFILE: 'disposable' }), false);
  assert.equal(shouldSkipPti({ APP_ENV: 'production', DB_TEST_PROFILE: 'industrial-disposable' }), false);
});
