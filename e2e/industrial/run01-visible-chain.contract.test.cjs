'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isRun01RawMaterialEligible } = require('./run01-visible-chain.contract.cjs');

test('RUN-01 ODC raw classifier matches the existing backend contract', () => {
  assert.equal(isRun01RawMaterialEligible({ family_id: 43, internal_code: 'TEST_ONLY_RAW_1' }), true);
  assert.equal(isRun01RawMaterialEligible({ familyId: 18, internalCode: 'MP-TEST_ONLY-RAW-1' }), true);
  assert.equal(isRun01RawMaterialEligible({ family_id: 18, internal_code: 'TF16-TEST_ONLY-RAW-1' }), false);
  assert.equal(isRun01RawMaterialEligible({ family_id: 18, internal_code: 'TEST-ONLY-CERT-001' }), false);
});
