'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../migrations/20261028190000-seed-extrusion-catalog-formulas');
const ptiMigration = require('../migrations/20261028200000-align-extrusion-pti-with-customer-catalog');

test('catalog seed migration skips clean production and synthetic industrial disposable profiles', () => {
  const shouldSkip = migration.__test.shouldSkipIndustrialCatalogSeed;
  assert.equal(shouldSkip({ APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' }), true);
  assert.equal(shouldSkip({ APP_ENV: 'production' }), true);
  assert.equal(shouldSkip({ APP_ENV: 'test', DB_TEST_PROFILE: 'disposable' }), false);
  assert.equal(shouldSkip({ APP_ENV: 'uat' }), false);
  assert.equal(shouldSkip({ APP_ENV: 'local', DB_TEST_PROFILE: 'industrial-disposable' }), false);
  const shouldSkipPti = ptiMigration.__test.shouldSkipIndustrialPtiCatalogReconciliation;
  assert.equal(shouldSkipPti({ APP_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable' }), true);
  assert.equal(shouldSkipPti({ APP_ENV: 'production' }), true);
  assert.equal(shouldSkipPti({ APP_ENV: 'test', DB_TEST_PROFILE: 'disposable' }), false);
  assert.equal(shouldSkipPti({ APP_ENV: 'uat' }), false);
  assert.equal(shouldSkipPti({ APP_ENV: 'local', DB_TEST_PROFILE: 'industrial-disposable' }), false);
});
