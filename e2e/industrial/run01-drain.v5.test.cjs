'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertDrainAllocation } = require('./run01-drain.v5.cjs');
const racks = () => Array.from({ length: 6 }, (_, i) => ({ id: i + 1, max_capacity: 100,
  current_quantity: i ? 0 : 8, current_pti_product_id: i ? null : 23, custody_shift_session_id: i ? null : 7 }));
test('six exact independent racks are accepted', () => assert.equal(assertDrainAllocation(racks(), [1,2,3,4,5,6], 23, 7, 1), true));
test('duplicate racks are rejected', () => assert.throws(() => assertDrainAllocation(racks(), [1,2,3,4,5,5], 23, 7, 1)));
test('unexpected competing rack is rejected', () => assert.throws(() => assertDrainAllocation([...racks(),
  { id: 7, max_capacity: 100, current_quantity: 0, custody_shift_session_id: null }], [1,2,3,4,5,6], 23, 7, 1)));
test('unexpected original balance is rejected', () => { const r = racks(); r[0].current_quantity = 9;
  assert.throws(() => assertDrainAllocation(r, [1,2,3,4,5,6], 23, 7, 1)); });
