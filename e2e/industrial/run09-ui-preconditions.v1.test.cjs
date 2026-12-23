'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readRows, assertEmptyStock, assertNoForeignEligibleRacks, selectActiveMix, openSecondaryOptions } = require('./run09-ui-preconditions.v1.cjs');

test('stock must be independently empty in lots and inventory', () => {
  assert.doesNotThrow(() => assertEmptyStock(1, [{ material_id: 1, is_active: true, available_amount: '0' }], [{ material_id: 1, amount: '0' }]));
  assert.doesNotThrow(() => assertEmptyStock(1, [], []));
  assert.throws(() => assertEmptyStock(1, [{ material_id: 1, is_active: true, available_amount: '1' }], []));
  assert.throws(() => assertEmptyStock(1, [], [{ material_id: 1, amount: '1' }]));
  assert.throws(() => assertEmptyStock(1, [], [{ material_id: 1, amount: '0', equivalent_available_amount: '2' }]),
    { code: 'RUN09_EQUIVALENT_STOCK_NOT_EMPTY' });
  assert.throws(() => assertEmptyStock(1, [], [{ material_id: 2, amount: '0' }]));
  assert.throws(() => assertEmptyStock(1, [], [{ material_id: 1 }]));
  assert.throws(() => readRows({ unexpected: [] }));
  assert.deepEqual(readRows({ data: { items: [] } }), []);
});

test('automatic rack allocation refuses any foreign eligible rack', () => {
  const rack = { id: 1, current_quantity: 0, max_capacity: 100, custody_shift_session_id: null };
  assert.throws(() => assertNoForeignEligibleRacks([rack], 3, 4), { code: 'RUN09_FOREIGN_RACK_ELIGIBLE' });
  assert.doesNotThrow(() => assertNoForeignEligibleRacks([{ ...rack, custody_shift_session_id: 9 }], 3, 4));
  assert.doesNotThrow(() => assertNoForeignEligibleRacks([{ ...rack, current_quantity: 100 }], 3, 4));
  assert.throws(() => assertNoForeignEligibleRacks([{ ...rack, current_quantity: 10, current_pti_product_id: 4 }], 3, 4));
});

test('expands the hidden machine list only when needed and selects the exact QR', async () => {
  let selected = 1, expanded = false, clicks = 0;
  const toggle = { waitFor: async () => {}, innerText: async () => `Extrusora ${selected} · mezcla activa`,
    click: async () => { expanded = !expanded; } };
  const card = { count: async () => 1, click: async () => { selected = 2; expanded = false; clicks++; } };
  const list = { isVisible: async () => expanded, getByRole: () => ({ filter: () => card }) };
  const page = { url: () => 'http://127.0.0.1:5174/extrusion/rack-ingress',
    locator: selector => selector.startsWith('button') ? toggle : list,
    getByText: () => ({ waitFor: async () => {} }) };
  const binding = { extruderId: 2, mixtureQr: 'EXT-000000001', ptiCode: 'TEST_ONLY_PTI' };
  await selectActiveMix(page, binding);
  await selectActiveMix(page, binding);
  assert.equal(clicks, 1);
});

test('secondary options are opened only when hidden', async () => {
  let visible = false, clicks = 0;
  const field = { isVisible: async () => visible, waitFor: async () => {} };
  const page = { getByPlaceholder: () => field, getByRole: () => ({ click: async () => { visible = true; clicks++; } }),
    locator: () => ({ filter: () => ({ locator: () => ({ locator: () => 'reason-select' }) }) }) };
  assert.equal((await openSecondaryOptions(page)).reason, 'reason-select');
  await openSecondaryOptions(page);
  assert.equal(clicks, 1);
});
