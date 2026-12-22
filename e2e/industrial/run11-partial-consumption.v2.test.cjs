'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run11 = require('./run11-partial-consumption.v2.cjs');

test('RUN11 resolves the active KG unit by the material reference, never by a fixed ID', () => {
  const material = { base_unit_id: 2, base_unit: { id: 2, code: 'KG' } };
  const units = [{ id: 1, code: 'PZA', is_active: true }, { id: 2, code: 'KG', is_active: true }];
  assert.equal(run11.resolveRun11KgUnit(material, units).id, 2);
  assert.throws(() => run11.resolveRun11KgUnit(material, units.slice(0, 1)), /exactly one active KG/);
  assert.throws(() => run11.resolveRun11KgUnit(material, [units[1], units[1]]), /exactly one active KG/);
  assert.throws(() => run11.resolveRun11KgUnit(material, [{ ...units[1], is_active: false }]), /exactly one active KG/);
});

const INSTANCE = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const EXECUTION = '50F31C3B-7621-4F72-9975-5CA9DF29E111';
const NS = run11.fixtureNamespace(EXECUTION);
const EXT_NS = 'TFQA-CERT-EXT-V2-20261214';
const sealedMaterial = { internal_code: 'MP-TEST-ONLY-RESIN-A', name: 'TEST_ONLY Resina base A',
  description: `${EXT_NS}; raw material measurement fixture only; no client catalog equivalence.`, is_active: true };
const extension = {
  status: 'SEALED',
  target: { database: run11.TARGET_DATABASE, marker: run11.TARGET_MARKER, instanceId: INSTANCE },
  extensionEvidence: { catalogScope: { references: { familyId: 26 } },
    fixtureCatalog: { namespace: EXT_NS, records: { materials: [sealedMaterial] } } },
};
const material = { id: 51, internal_code: sealedMaterial.internal_code, name: sealedMaterial.name, family_id: 26,
  base_unit: { code: 'KG' }, description: sealedMaterial.description, is_active: true };
const lots = [
  { id: 601, material_id: 51, folio: `${NS}-RECEIPT-01`, available_amount: 250, presentation_quantity: 0, is_active: true, qr_code: { qr_code: 'ALM-R11-A' } },
  { id: 602, material_id: 51, folio: `${NS}-RECEIPT-02`, available_amount: 250, presentation_quantity: 0, is_active: true, qr_code: { qr_code: 'ALM-R11-B' } },
];
const order = { id: 701, uuid: '879fc8d3-a4f3-4b13-b70c-a4393ce45866', status: 'PENDIENTE', notes: `${NS} ODC 500 KG TEST_ONLY`,
  items: [
    { id: 501, material_id: 51, lote_id: 601, requested_quantity: 250, fulfilled_quantity: 0 },
    { id: 502, material_id: 51, lote_id: 602, requested_quantity: 250, fulfilled_quantity: 0 },
  ] };
const binding = run11.assertRun11FixtureBindings({ extension, extensionFileSha256: 'a'.repeat(64), expectedInstanceId: INSTANCE,
  material, qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, lots, order });

function firstPartialState() {
  return {
    binding: { ...binding, orderId: order.id },
    order: { ...order, status: 'PREPARANDO', items: [
      { ...order.items[0], fulfilled_quantity: 250, child_qr: { qr_code: 'ALM-R11-A-SN1' } },
      { ...order.items[1], fulfilled_quantity: 0 },
    ] },
    lots: [ { ...lots[0], available_amount: 0, is_active: false }, lots[1] ],
    inventory: { available_quantity: 250 },
    movements: [{ id: 901, type: 'CONSUMPTION', quantity_change: -250, consumption_order_id: order.id, consumption_order_item_id: 501 }],
    traceability: 'ALM-R11-A ALM-R11-A-SN1',
  };
}

test('RUN11 v2 binds exact sealed material, two independent 250 KG lots, and a 500 KG pending FIFO order', () => {
  assert.equal(binding.totalRequestedKg, 500);
  assert.deepEqual(binding.lotLines.map((row) => row.quantityKg), [250, 250]);
  assert.equal(binding.namespace, NS);
  assert.throws(() => run11.assertRun11FixtureBindings({ extension: { ...extension, target: { ...extension.target, instanceId: '11111111-1111-4111-8111-111111111111' } },
    extensionFileSha256: 'a'.repeat(64), expectedInstanceId: INSTANCE, material, qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, lots, order }),
  { code: 'RUN11_FIXTURE_BINDING_INVALID' });
});

test('RUN11 accepts complete 250 KG packages and rejects incompatible presentation units or sizes', () => {
  const args = { extension, extensionFileSha256: 'a'.repeat(64), expectedInstanceId: INSTANCE, material,
    qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, order };
  const packaged = lots.map((lot) => ({ ...lot, presentation_quantity: 250, presentation_unit: 'KG' }));
  assert.equal(run11.assertRun11FixtureBindings({ ...args, lots: packaged }).totalRequestedKg, 500);
  assert.throws(() => run11.assertRun11FixtureBindings({ ...args, lots: packaged.map((lot) => ({ ...lot, presentation_unit: 'PZA' })) }),
    { code: 'RUN11_LOT_BINDING_INVALID' });
  assert.throws(() => run11.assertRun11FixtureBindings({ ...args, lots: packaged.map((lot) => ({ ...lot, presentation_quantity: 125 })) }),
    { code: 'RUN11_LOT_BINDING_INVALID' });
});

test('RUN11 first visible partial leaves 250 KG pending and one child/movement', () => {
  const state = firstPartialState();
  const result = run11.assertRun11FirstPartial(state);
  assert.equal(result.orderPendingKg, 250);
  assert.equal(result.inventoryKg, 250);
  assert.equal(result.movementIds.length, 1);
});

test('RUN11 second visible operation consumes only the remaining 250 KG without duplicating the first debit', () => {
  const first = firstPartialState();
  const firstState = run11.assertRun11FirstPartial(first);
  const final = run11.assertRun11CompleteWithoutDoubleDebit({
    binding: first.binding,
    firstState,
    order: { ...order, status: 'SURTIDA', items: [
      { ...order.items[0], fulfilled_quantity: 250, child_qr: { qr_code: 'ALM-R11-A-SN1' } },
      { ...order.items[1], fulfilled_quantity: 250, child_qr: { qr_code: 'ALM-R11-B-SN1' } },
    ] },
    lots: [ { ...lots[0], available_amount: 0, is_active: false }, { ...lots[1], available_amount: 0, is_active: false } ],
    inventory: { available_quantity: 0 },
    movements: [
      ...first.movements,
      { id: 902, type: 'CONSUMPTION', quantity_change: -250, consumption_order_id: order.id, consumption_order_item_id: 502 },
    ],
    traceability: 'ALM-R11-A-SN1 ALM-R11-B-SN1',
  });
  assert.equal(final.orderFulfilledKg, 500);
  assert.equal(final.duplicateDebitCount, 0);
  assert.equal(final.distinctChildQrCount, 2);
});

test('RUN11 uses a separate compatible ODC for the remaining 250 KG and keeps the original ODC partial', () => {
  const first = firstPartialState();
  const firstState = run11.assertRun11FirstPartial(first);
  const firstSnapshot = JSON.parse(JSON.stringify(first));
  const result = run11.assertRun11FollowupOperationConsumesRemainder({
    binding: first.binding,
    firstState,
    firstOrder: first.order,
    followupOrder: { id: 702, uuid: '06e4625b-5ab1-419d-aa2d-008541711037', status: 'SURTIDA', items: [
      { id: 503, material_id: 51, lote_id: 602, requested_quantity: 250, fulfilled_quantity: 250,
        child_qr: { qr_code: 'ALM-R11-B-SN2' } },
    ] },
    followupItemId: 503,
    lots: [ { ...lots[0], available_amount: 0, is_active: false }, { ...lots[1], available_amount: 0, is_active: false } ],
    inventory: { available_quantity: 0 },
    movements: [
      ...first.movements,
      { id: 902, type: 'CONSUMPTION', quantity_change: -250, consumption_order_id: 702, consumption_order_item_id: 503 },
    ],
    traceability: 'ALM-R11-A ALM-R11-A-SN1 ALM-R11-B ALM-R11-B-SN2',
  });
  assert.deepEqual(first, firstSnapshot);
  assert.equal(result.firstOrderPendingKg, 250);
  assert.equal(result.followupOrderFulfilledKg, 250);
  assert.equal(result.duplicateDebitCount, 0);
});

test('RUN11 rejects a duplicated first movement or any extra second debit', () => {
  const first = firstPartialState();
  const firstState = run11.assertRun11FirstPartial(first);
  assert.throws(() => run11.assertRun11CompleteWithoutDoubleDebit({
    binding: first.binding, firstState,
    order: { ...order, status: 'SURTIDA', items: [
      { ...order.items[0], fulfilled_quantity: 500, child_qr: { qr_code: 'ALM-R11-A-SN1' } },
      { ...order.items[1], fulfilled_quantity: 250, child_qr: { qr_code: 'ALM-R11-B-SN1' } },
    ] },
    lots: [ { ...lots[0], available_amount: 0, is_active: false }, { ...lots[1], available_amount: 0, is_active: false } ],
    inventory: { available_quantity: 0 },
    movements: [
      ...first.movements,
      { id: 902, type: 'CONSUMPTION', quantity_change: -250, consumption_order_id: order.id, consumption_order_item_id: 501 },
      { id: 903, type: 'CONSUMPTION', quantity_change: -250, consumption_order_id: order.id, consumption_order_item_id: 502 },
    ],
    traceability: 'ALM-R11-A-SN1 ALM-R11-B-SN1',
  }), { code: 'RUN11_MOVEMENT_READBACK_UNAVAILABLE' });
});

test('RUN11 requires the exact material code and family ID sealed by v2, while accepting MP- classification', () => {
  assert.throws(() => run11.assertRun11FixtureBindings({ extension: { ...extension,
    extensionEvidence: { ...extension.extensionEvidence, catalogScope: { references: { familyId: 18 } } } },
  extensionFileSha256: 'a'.repeat(64), expectedInstanceId: INSTANCE, material, qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, lots, order }),
  { code: 'RUN11_FIXTURE_BINDING_INVALID' });
  assert.throws(() => run11.assertRun11FixtureBindings({ extension: { ...extension,
    extensionEvidence: { ...extension.extensionEvidence, fixtureCatalog: { namespace: EXT_NS, records: { materials: [{ internal_code: 'MP-OTHER', is_active: true }] } } } },
  extensionFileSha256: 'a'.repeat(64), expectedInstanceId: INSTANCE, material, qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, lots, order }),
  { code: 'RUN11_FIXTURE_BINDING_INVALID' });
});

test('RUN11 accepts the real sealed provenance shape and rejects changed material metadata', () => {
  assert.equal(material.description.includes('TEST_ONLY'), false);
  assert.equal(run11.matchesSealedTestOnlyMaterial(material, sealedMaterial, EXT_NS), true);
  for (const changed of [
    { ...material, name: 'TEST_ONLY altered name' },
    { ...material, description: `${EXT_NS}; altered description` },
    { ...material, internal_code: 'MP-OTHER' },
  ]) {
    assert.equal(run11.matchesSealedTestOnlyMaterial(changed, sealedMaterial, EXT_NS), false);
    assert.throws(() => run11.assertRun11FixtureBindings({ extension, extensionFileSha256: 'a'.repeat(64),
      expectedInstanceId: INSTANCE, material: changed, qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]`, assigned_area: { code: 'ALMACEN' } }, lots, order }),
    { code: 'RUN11_FIXTURE_BINDING_INVALID' });
  }
  assert.equal(run11.matchesSealedTestOnlyMaterial(material, sealedMaterial, ''), false);
});

test('RUN11 visible scan factory requires batch-backed QR readback for the exact TEST_ONLY namespace', async () => {
  const action = run11.createVisibleScanAction({ qrCode: 'ALM-R11-A', namespace: NS,
    qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]` },
    qrReadback: { batch_id: 88, qr_code: 'ALM-R11-A', status: 'UNASSIGNED', is_active: true, assigned_area: { code: 'ALMACEN' } },
  });
  const used = [];
  const locator = { click: async () => { used.push('click'); }, fill: async (value) => { used.push(value); }, last() { return this; } };
  const ui = { getByRole: (role, options) => { used.push(options.name); return locator; }, getByPlaceholder: (value) => { used.push(value); return locator; } };
  await action(ui);
  assert.equal(used.includes('Escribe o pistolea el código QR...'), true);
  assert.equal(used.includes('ALM-R11-A'), true);
  assert.throws(() => run11.createVisibleScanAction({ qrCode: 'ALM-R11-A', namespace: NS,
    qrBatch: { id: 88, notes: `[TEST_ONLY:${NS}]` }, qrReadback: { batch_id: 89, qr_code: 'ALM-R11-A' } }),
  { code: 'RUN11_SCAN_QR_INVALID' });
});
