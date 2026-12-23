'use strict';

// Readback contract for an actual TEST_ONLY rack created by the operator flow.
// The QR remains the system-issued identity, bound to its recorded batch.
function assertRealRack({ scenario, rack, loom, bom, scannedPti, compatiblePti, qr, batch, trace, productionEntry }) {
  const same = (a, b) => Number.isSafeInteger(Number(a)) && Number(a) > 0 && Number(a) === Number(b);
  const fail = () => { throw Object.assign(new Error('RUN-17 real rack provenance or incompatibility is unproven.'), { code: 'RUN17_REAL_RACK_UNVERIFIED' }); };
  const ns = String(scenario?.fixtureNamespace || '');
  const code = String(qr?.qr_code || '');
  if (scenario?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !ns.startsWith('TEST_ONLY:') ||
      !same(scannedPti?.id, scenario.scannedPtiProductId) || scannedPti.code !== scenario.scannedPtiCode || scannedPti.is_active !== true ||
      !same(compatiblePti?.id, scenario.compatiblePtiProductId) || compatiblePti.code !== scenario.compatiblePtiCode || compatiblePti.is_active !== true ||
      same(scannedPti.id, compatiblePti.id) || !same(loom?.id, scenario.loomId) || !same(bom?.id, scenario.bomId) ||
      loom.is_active !== true || bom.is_active !== true || bom.is_provisional === true || bom.code !== scenario.bomCode ||
      !same(loom.subarea_id, bom.subarea_id) || rack?.destination_subarea_id != null || rack.destination_route !== 'TELARES_ROLLO' ||
      !same(rack.current_pti_product_id, scannedPti.id) ||
      !(rack.status === 'DISPONIBLE' || (rack.status === 'LLENO' && Number(rack.current_quantity) === Number(rack.max_capacity))) ||
      Number(rack.current_quantity) < 1 ||
      !Array.isArray(loom.supported_pti_types) || !loom.supported_pti_types.map(Number).includes(Number(scannedPti.id)) ||
      !Array.isArray(loom.supported_bom_ids) || !loom.supported_bom_ids.map(Number).includes(Number(bom.id)) ||
      !Array.isArray(bom.items) || bom.items.some((i) => same(i.pti_product_id ?? i.ptiProduct?.id, scannedPti.id)) ||
      !bom.items.some((i) => same(i.pti_product_id ?? i.ptiProduct?.id, compatiblePti.id)) ||
      !/^(EXT|ALM)-\d{9}$/.test(code) || qr.is_active !== true || qr.status !== 'IN_USE' ||
      (qr.purpose != null && qr.purpose !== 'PTI_RACK') ||
      !same(qr.id, trace?.qr?.id) || trace.qr.code !== code || !same(qr.batch_id, trace.qr.batch_id) || !same(qr.batch_id, batch?.id) ||
      !String(batch?.notes || '').includes(ns) || !String(batch.notes).includes('TEST_ONLY') || rack.qr_code !== code ||
      !same(productionEntry?.rack_id, rack.id) || !same(productionEntry?.pti_product_id, scannedPti.id) ||
      trace?.traceable_item?.metadata?.pti_code !== scannedPti.code ||
      !Array.isArray(trace?.traceability_events) || !trace.traceability_events.some((e) =>
        e.entity_type === 'PtiRack' && e.event_type === 'ASIGNACION_QR_RACK_PTI' && same(e.entity_id, rack.id) &&
        e.metadata?.qr_code === code) || !trace.traceability_events.some((e) =>
        e.entity_type === 'ExtrusionProductionEntry' && e.event_type === 'PRODUCCION_EXTRUSION' && same(e.entity_id, productionEntry.id))) fail();
  return Object.freeze({ loomId: Number(loom.id), bomId: Number(bom.id), rackId: Number(rack.id), rackQrCode: code,
    qrId: Number(qr.id), batchId: Number(batch.id), namespace: ns });
}

module.exports = { assertRealRack };
