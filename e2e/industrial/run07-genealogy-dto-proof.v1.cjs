'use strict';

// The scan DTO exposes direct genealogy as nodes with qrId, link_type and
// quantity_generated/scrap_quantity. It does not expose link metadata.
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'RUN07_GENEALOGY_DTO_INVALID' });
}
const sameId = (a, b) => Number.isSafeInteger(Number(a)) && Number(a) > 0 && Number(a) === Number(b);
const sameKg = (a, b) => a != null && b != null && Number.isFinite(Number(a)) && Number.isFinite(Number(b)) &&
  Math.abs(Number(a) - Number(b)) < 0.0005;
function one(list, predicate, message) {
  check(Array.isArray(list), message);
  const found = list.filter(predicate);
  check(found.length === 1, message);
  return found[0];
}

function assertRun07Genealogy({ mixTraceability, rackTraceability, sourceQueue, scenario, productionEntries, sourceRackRows }) {
  const mixQr = String(sourceQueue?.consumption_order_qr_id || '');
  const ptiId = scenario?.source?.ptiProductId;
  const ptiCode = scenario?.source?.ptiCode;
  const mix = mixTraceability?.traceable_item;
  check(mixQr && ptiCode && sameId(ptiId, ptiId) && mixTraceability?.scanned_code === mixQr &&
    mix?.item_type === 'PREPARED_MIX' && sameId(mix.id, mix.id) && sameId(mix.qr_code_id, mixTraceability?.qr?.id),
  'Source scan does not identify the prepared mix.');
  check(Array.isArray(productionEntries) && productionEntries.length > 0 && Array.isArray(sourceRackRows) &&
    sourceRackRows.length === productionEntries.length && Array.isArray(rackTraceability) && rackTraceability.length === productionEntries.length &&
    new Set(productionEntries.map(e => Number(e.id))).size === productionEntries.length &&
    new Set(productionEntries.map(e => Number(e.rack_id))).size === productionEntries.length, 'Production or rack cardinality differs.');
  const children = mixTraceability.traceability_links?.children;
  check(Array.isArray(children) && children.filter(n => n.link_type === 'TRANSFORMACION').length === productionEntries.length,
    'Source scan has missing or unexpected direct transformation links.');
  const proof = [];
  for (const entry of productionEntries) {
    check(sameId(entry.id, entry.id) && sameId(entry.queue_id, sourceQueue.id) && sameId(entry.pti_product_id, ptiId) && entry.mixture_qr === mixQr,
      'Production entry does not bind the source queue and PTI.');
    const rack = one(sourceRackRows, r => sameId(r.id, entry.rack_id), 'Production rack is missing or ambiguous.');
    const rackQr = String(rack.qr_code || '');
    check(rackQr && sameId(rack.current_pti_product_id, ptiId), 'Rack does not identify the source PTI.');
    const scan = one(rackTraceability, s => s?.scanned_code === rackQr, 'Rack scan is missing or ambiguous.');
    const item = scan.traceable_item;
    check(item?.item_type === 'INTERMEDIATE_PRODUCT' && sameId(item.id, item.id) && sameId(item.qr_code_id, scan.qr?.id) &&
      sameId(item.metadata?.pti_product_id, ptiId) && item.metadata?.pti_code === ptiCode, 'Rack traceable item does not bind the source PTI.');
    const child = one(children, n => n.qrId === rackQr && n.link_type === 'TRANSFORMACION', 'Direct source-to-rack link is missing or ambiguous.');
    check(sameId(child.id, child.id), 'Direct transformation link has no valid identity.');
    const parent = one(scan.traceability_links?.parents, n => n.qrId === mixQr && n.link_type === 'TRANSFORMACION' && String(n.id) === String(child.id),
      'Rack-to-source reciprocal link is missing or ambiguous.');
    const event = one(scan.traceability_events, e => e.event_type === 'PRODUCCION_EXTRUSION' && e.entity_type === 'ExtrusionProductionEntry' &&
      String(e.entity_id) === String(entry.id), 'Production event is missing or ambiguous.');
    const meta = event.metadata;
    check(sameId(event.id, event.id) && Number(entry.net_weight_kg) > 0 && Number(meta?.scrap_weight_kg) >= 0 &&
      meta?.mixture_qr === mixQr && sameId(meta.pti_product_id, ptiId) && sameId(meta.production_entry_id, entry.id) &&
      sameKg(meta.net_weight_kg, entry.net_weight_kg) && sameKg(child.quantity_generated, entry.net_weight_kg) &&
      sameKg(parent.quantity_generated, entry.net_weight_kg) && sameKg(child.scrap_quantity, meta.scrap_weight_kg) &&
      sameKg(parent.scrap_quantity, meta.scrap_weight_kg) &&
      sameKg(Number(entry.net_weight_kg) + Number(meta.scrap_weight_kg), entry.mixture_consumed_kg),
    'Production, event and direct genealogy weights differ.');
    proof.push({ entryId: Number(entry.id), rackId: Number(rack.id), rackQr, linkId: String(child.id), eventId: Number(event.id) });
  }
  return Object.freeze(proof);
}

module.exports = { assertRun07Genealogy };
