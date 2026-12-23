'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertRun07Genealogy } = require('./run07-genealogy-dto-proof.v1.cjs');

function fixture() {
  const sourceQueue = { id: 3, consumption_order_qr_id: 'TEST_ONLY_MIX' };
  const scenario = { source: { ptiProductId: 8, ptiCode: 'TEST_ONLY_PTI' } };
  const sourceRackRows = [1, 2].map(i => ({ id: i + 10, qr_code: `TEST_ONLY_RACK_${i}`, current_pti_product_id: 8 }));
  const productionEntries = sourceRackRows.map((r, i) => ({ id: i + 20, queue_id: 3, rack_id: r.id, pti_product_id: 8,
    mixture_qr: 'TEST_ONLY_MIX', net_weight_kg: 90, mixture_consumed_kg: 95 }));
  const node = (id, qrId) => ({ id: String(id), qrId, link_type: 'TRANSFORMACION', quantity_generated: '90.000', scrap_quantity: '5.000' });
  const mixTraceability = { scanned_code: 'TEST_ONLY_MIX', qr: { id: 40 },
    traceable_item: { id: 50, qr_code_id: 40, item_type: 'PREPARED_MIX' },
    traceability_links: { children: sourceRackRows.map((r, i) => node(i + 60, r.qr_code)) } };
  const rackTraceability = sourceRackRows.map((r, i) => ({ scanned_code: r.qr_code, qr: { id: i + 70 },
    traceable_item: { id: i + 80, qr_code_id: i + 70, item_type: 'INTERMEDIATE_PRODUCT', metadata: { pti_product_id: 8, pti_code: 'TEST_ONLY_PTI' } },
    traceability_links: { parents: [node(i + 60, 'TEST_ONLY_MIX')] },
    traceability_events: [{ id: i + 90, event_type: 'PRODUCCION_EXTRUSION', entity_type: 'ExtrusionProductionEntry', entity_id: String(i + 20),
      metadata: { production_entry_id: i + 20, mixture_qr: 'TEST_ONLY_MIX', pti_product_id: 8, net_weight_kg: 90, scrap_weight_kg: 5 } }] }));
  return { sourceQueue, scenario, sourceRackRows, productionEntries, mixTraceability, rackTraceability };
}

test('proves direct reciprocal links, events and mass using scan DTOs', () => {
  assert.deepEqual(assertRun07Genealogy(fixture()).map(p => p.linkId), ['60', '61']);
});

test('rejects absent, duplicate, unrelated or inconsistent evidence', () => {
  for (const mutate of [
    f => { f.mixTraceability = 'QR consultado correctamente.'; },
    f => { f.mixTraceability.traceability_links.children.pop(); },
    f => { f.rackTraceability[0].traceability_links.parents[0].id = '999'; },
    f => { f.rackTraceability[0].traceability_events.push(f.rackTraceability[0].traceability_events[0]); },
    f => { f.rackTraceability[1].traceability_events[0].metadata.scrap_weight_kg = 4; },
    f => { f.rackTraceability[0].traceable_item.metadata.pti_product_id = 9; },
    f => { f.productionEntries[1].rack_id = f.productionEntries[0].rack_id; },
  ]) {
    const f = fixture(); mutate(f);
    assert.throws(() => assertRun07Genealogy(f), { code: 'RUN07_GENEALOGY_DTO_INVALID' });
  }
});
