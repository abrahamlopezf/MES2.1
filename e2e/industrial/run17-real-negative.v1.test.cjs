'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { executeRealNegative, buildRequest } = require('./run17-real-negative.v1.cjs');

function fixture() {
  const namespace = 'TEST_ONLY:TF-RUN-17-012345abcdefRUN17';
  const code = 'EXT-000000123';
  const scenario = { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: namespace, scannedPtiProductId: 1,
    scannedPtiCode: 'BLUE', compatiblePtiProductId: 2, compatiblePtiCode: 'CONTROL', loomId: 3, bomId: 4, bomCode: 'BOM' };
  const snapshot = {
    scannedPti: { id: 1, code: 'BLUE', is_active: true }, compatiblePti: { id: 2, code: 'CONTROL', is_active: true },
    loom: { id: 3, is_active: true, subarea_id: 5, supported_pti_types: [1, 2], supported_bom_ids: [4] },
    bom: { id: 4, code: 'BOM', is_active: true, subarea_id: 5, items: [{ pti_product_id: 2 }] },
    rack: { id: 6, qr_code: code, current_pti_product_id: 1, status: 'DISPONIBLE', current_quantity: 100,
      destination_subarea_id: null, destination_route: 'TELARES_ROLLO' },
    qr: { id: 7, qr_code: code, batch_id: 8, is_active: true, status: 'IN_USE', purpose: 'PTI_RACK' },
    batch: { id: 8, notes: namespace + ' TEST_ONLY' },
    trace: { qr: { id: 7, code, batch_id: 8 }, traceable_item: { metadata: { pti_code: 'BLUE' } },
      traceability_events: [{ entity_type: 'PtiRack', event_type: 'ASIGNACION_QR_RACK_PTI', entity_id: 6, metadata: { qr_code: code } },
        { entity_type: 'ExtrusionProductionEntry', event_type: 'PRODUCCION_EXTRUSION', entity_id: 9 }] },
    wip: [],
  };
  const seal = { runId: 'RUN-17', testOnly: true, instance: 'instance', chainSha256: 'seal', namespace,
    loomId: 3, bomId: 4, rackId: 6, rackQrCode: code, qrId: 7, batchId: 8, productionEntry: { id: 9, rack_id: 6, pti_product_id: 1 } };
  return { scenario, snapshot, seal };
}
function harness({ mutate = false, observed = true, status = 409 } = {}) {
  const { scenario, snapshot, seal } = fixture();
  const events = [];
  let reads = 0;
  let posts = 0;
  const args = { scenario, seal, instance: 'instance', chainSha256: 'seal',
    read: async () => { const copy = structuredClone(snapshot); if (++reads > 1 && mutate) copy.wip.push(1); return copy; },
    journal: event => events.push(event.event),
    observe: () => ({ stop() {}, assertExactOne() { if (!observed) throw new Error('not observed'); } }),
    postOnce: async (url, payload) => { posts++; assert.equal(url, '/api/telares/looms/3/load-creel');
      assert.equal(payload.rack_transfers[0].scanned_qr, 'EXT-000000123');
      return { status, body: { success: false, code: 'PTI_NOT_IN_SELECTED_BOM',
        message: 'El PTI seleccionado no está configurado en la ficha BOM. Revisa el PTI y la posición requerida antes de transferirlo.' } }; },
  };
  return { args, events, posts: () => posts };
}
test('only a single observed rejection with unchanged persisted snapshot passes', async () => {
  const good = harness();
  assert.equal((await executeRealNegative(good.args)).status, 'PASS');
  assert.deepEqual(good.events, ['NEGATIVE_POST_ARMED', 'NEGATIVE_RESULT']);
  assert.equal(good.posts(), 1);
  for (const options of [{ mutate: true }, { observed: false }, { status: 500 }]) {
    const bad = harness(options);
    assert.equal((await executeRealNegative(bad.args)).status, 'PARTIAL');
    assert.equal(bad.posts(), 1);
  }
});
test('wrong identity and malformed QR fail before dispatch', async () => {
  const bad = harness();
  bad.args.instance = 'other';
  await assert.rejects(executeRealNegative(bad.args), { code: 'RUN17_SEAL_MISMATCH' });
  assert.equal(bad.posts(), 0);
  assert.throws(() => buildRequest({ loomId: 1, bomId: 2, rackId: 3, rackQrCode: 'TEST_ONLY-fake' }));
});
test('unreleased custody prevents a misleading BOM rejection test', async () => {
  const blocked = harness();
  const read = blocked.args.read;
  blocked.args.read = async () => { const snapshot = await read(); snapshot.rack.custody_shift_session_id = 42; return snapshot; };
  await assert.rejects(executeRealNegative(blocked.args), { code: 'RUN17_CUSTODY_NOT_RELEASED' });
  assert.equal(blocked.posts(), 0);
});
