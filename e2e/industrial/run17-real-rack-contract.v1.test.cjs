'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRealRack } = require('./run17-real-rack-contract.v1.cjs');

function fixture() {
  const namespace = 'TEST_ONLY:TF-RUN-17-fixture';
  const code = 'EXT-000000123';
  return {
    scenario: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: namespace, scannedPtiProductId: 1,
      scannedPtiCode: 'BLUE', compatiblePtiProductId: 2, compatiblePtiCode: 'CONTROL', loomId: 3, bomId: 4, bomCode: 'BOM' },
    scannedPti: { id: 1, code: 'BLUE', is_active: true }, compatiblePti: { id: 2, code: 'CONTROL', is_active: true },
    loom: { id: 3, is_active: true, subarea_id: 5, supported_pti_types: [1, 2], supported_bom_ids: [4] },
    bom: { id: 4, code: 'BOM', is_active: true, subarea_id: 5, items: [{ pti_product_id: 2 }] },
    rack: { id: 6, qr_code: code, current_pti_product_id: 1, status: 'DISPONIBLE', current_quantity: 1,
      destination_subarea_id: null, destination_route: 'TELARES_ROLLO' },
    qr: { id: 7, qr_code: code, batch_id: 8, is_active: true, status: 'IN_USE', purpose: 'PTI_RACK' },
    batch: { id: 8, notes: `${namespace} TEST_ONLY` },
    productionEntry: { id: 9, rack_id: 6, pti_product_id: 1 },
    trace: { qr: { id: 7, code, batch_id: 8 }, traceable_item: { metadata: { pti_code: 'BLUE' } },
      traceability_events: [{ entity_type: 'PtiRack', event_type: 'ASIGNACION_QR_RACK_PTI', entity_id: 6, metadata: { qr_code: code } },
        { entity_type: 'ExtrusionProductionEntry', event_type: 'PRODUCCION_EXTRUSION', entity_id: 9 }] },
  };
}

test('binds system-issued QR only with exact batch and production genealogy', () => {
  assert.equal(assertRealRack(fixture()).rackQrCode, 'EXT-000000123');
  const full = fixture();
  full.rack.status = 'LLENO';
  full.rack.max_capacity = full.rack.current_quantity;
  assert.equal(assertRealRack(full).rackId, full.rack.id);
  for (const mutate of [x => { x.batch.notes = 'other'; }, x => { x.bom.items.push({ pti_product_id: 1 }); },
    x => { x.productionEntry.rack_id = 100; }, x => { x.trace.qr.id = 100; },
    x => { x.rack.destination_route = 'LAMINADO'; }, x => { x.trace.traceability_events = []; },
    x => { x.rack.status = 'LLENO'; x.rack.max_capacity = 100; }]) {
    const value = fixture(); mutate(value);
    assert.throws(() => assertRealRack(value), { code: 'RUN17_REAL_RACK_UNVERIFIED' });
  }
});
