'use strict';

const { assertPersistedReadback } = require('./run07-production-change.visible.v5.cjs');

function requireProof(ok, message) {
  if (!ok) throw Object.assign(new Error(`RUN-07 readback unconfirmed: ${message}`), { code: 'RUN07_READBACK_UNCONFIRMED' });
}
const eq = (a, b) => a != null && b != null && Number.isFinite(Number(a)) && Math.abs(Number(a) - Number(b)) < 0.0005;

// Classify only the documented cross-QR projection defect. Every other mismatch
// remains unconfirmed. All arguments come from independent application GETs.
function classifyChangeoverReadback({ persisted, sourceLogs, sourceMassBalance: source, targetMassBalance: target }, binding) {
  const args = { queues: persisted.queues, transition: persisted.transition, scrapLogs: persisted.transitionLogs,
    sourceMassBalance: source, targetMassBalance: target };
  const refs = binding.references, mass = binding.changeover.massBalance;
  const logs = [...new Map((sourceLogs || []).map(log => [Number(log.id), log])).values()];
  const inline = logs.filter(log => log.from_mixture_qr_id === refs.activeQueue.qr && log.to_mixture_qr_id == null &&
    log.transition_id == null && log.category === 'OPERATIVA' && log.reason === 'DESPERDICIO_OPERATIVO' && log.actual_weight_kg == null);
  const incoming = logs.filter(log => Number(log.transition_id) === Number(persisted.transition.id) &&
    log.category === 'MEZCLA_NUEVA' && log.reason === 'PURGA_TRANSICION_ESTIMADA' &&
    log.from_mixture_qr_id === refs.activeQueue.qr && log.to_mixture_qr_id === refs.waitingQueue.qr && log.actual_weight_kg == null);
  const entries = source?.production_entries || [];
  const sum = (rows, key) => Number(rows.reduce((n, row) => n + Number(row[key] || 0), 0).toFixed(3));
  requireProof(logs.length === 2 && inline.length === 1 && incoming.length === 1 &&
    eq(inline[0].estimated_weight_kg, mass.productionScrapKg) && eq(incoming[0].estimated_weight_kg, 12.5) &&
    entries.length === 2 && new Set(entries.map(e => Number(e.id))).size === 2 &&
    new Set(entries.map(e => Number(e.rack_id))).size === 2 && entries.every(e => Number(e.id) > 0 && Number(e.rack_id) > 0 &&
      Number(e.queue_id) === Number(refs.activeQueue.id) && Number(e.pieces) === 100 && eq(e.net_weight_kg, 90)) &&
    eq(sum(entries, 'pieces'), 200) && eq(sum(entries, 'net_weight_kg'), mass.goodOutputKg) &&
    eq(source.batch_size_kg, mass.inputKg) && eq(source.good_output_kg, mass.goodOutputKg) &&
    eq(source.remaining_mixture_kg, mass.remainingKg) && eq(target?.batch_size_kg, 250) &&
    eq(target?.good_output_kg, 0) && eq(target?.remaining_mixture_kg, 237.5) &&
    eq(mass.inputKg - mass.goodOutputKg - Number(inline[0].estimated_weight_kg), mass.remainingKg) &&
    eq(250 - Number(incoming[0].estimated_weight_kg), target.remaining_mixture_kg),
  'persisted production, rack or attributed scrap does not reconcile');
  const evidence = { source: { inputKg: Number(source.batch_size_kg), goodKg: Number(source.good_output_kg),
    attributedScrapKg: Number(inline[0].estimated_weight_kg), remainingKg: Number(source.remaining_mixture_kg),
    apiScrapKg: Number(source.total_scrap_kg), apiVarianceKg: Number(source.unexplained_variance_kg),
    productionEntryIds: entries.map(e => Number(e.id)), rackIds: entries.map(e => Number(e.rack_id)) },
    target: { attributedScrapKg: Number(incoming[0].estimated_weight_kg), remainingKg: Number(target.remaining_mixture_kg) },
    scrapLogIds: logs.map(log => Number(log.id)), transitionId: Number(persisted.transition.id) };
  if (eq(source.total_scrap_kg, inline[0].estimated_weight_kg) && eq(source.unexplained_variance_kg, 0) &&
      eq(target.unexplained_variance_kg, 0)) {
    assertPersistedReadback(args, binding);
    return { status: 'PASS', projectionDefect: null, ...evidence };
  }
  requireProof(eq(source.total_scrap_kg, Number(inline[0].estimated_weight_kg) + Number(incoming[0].estimated_weight_kg)) &&
    eq(source.unexplained_variance_kg, -Number(incoming[0].estimated_weight_kg)) && eq(target.unexplained_variance_kg, 0),
    'mismatch does not match the known cross-QR projection defect');
  // Recheck all remaining transition assertions against independently attributed
  // source records. The original API projection remains recorded unchanged.
  assertPersistedReadback({ ...args, sourceMassBalance: { ...source, total_scrap_kg: Number(inline[0].estimated_weight_kg) } }, binding);
  return { status: 'PARTIAL', projectionDefect: 'SOURCE_INCLUDES_INCOMING_TRANSITION_SCRAP', ...evidence };
}

module.exports = { classifyChangeoverReadback };
