'use strict';

// Read-only assessment of the proposed TEST_ONLY destination close. No HTTP or
// database mutations are performed here. The ingress UI submits estimated scrap.
const CONTRACT = Object.freeze({
  provenance: 'TEST_ONLY_SYNTHETIC', incomingKg: 237.5, pieces: 250,
  unitKg: 0.9, operationalScrapKg: 12.5, rackPieces: Object.freeze([100, 100, 50]),
});

const eq = (a, b) => a != null && b != null && Number.isFinite(Number(a)) &&
  Math.abs(Number(a) - Number(b)) < 0.0005;

function assessDestinationClose({ binding, queues, targetBalance, scrapLogs, targetPti }) {
  const fail = (message) => { throw Object.assign(new Error(message), { code: 'RUN07_CLOSE_PROOF_INVALID' }); };
  const ref = binding?.references?.waitingQueue;
  const source = binding?.references?.activeQueue;
  const pti = binding?.references?.targetFormula;
  if (!ref?.qr || !source?.qr || !pti?.ptiProductId || !Array.isArray(queues) || !Array.isArray(scrapLogs)) {
    fail('Faltan referencias selladas o lecturas independientes de RUN-07.');
  }
  const target = queues.filter(q => Number(q.id) === Number(ref.id) && q.consumption_order_qr_id === ref.qr);
  const old = queues.filter(q => Number(q.id) === Number(source.id) && q.consumption_order_qr_id === source.qr);
  if (target.length !== 1 || old.length !== 1 || target[0].status !== 'ACTIVA' || old[0].status !== 'CANCELADA' ||
      Number(target[0].formula_id) !== Number(pti.id) || Number(target[0].extruder_id) !== Number(binding.references.extruderId) ||
      Number(target[0].shift_session_id) !== Number(binding.references.shiftSessionId) ||
      Number(targetPti?.id) !== Number(pti.ptiProductId) || !eq(targetPti?.net_unit_weight_kg, CONTRACT.unitKg) ||
      !eq(targetBalance?.remaining_mixture_kg, CONTRACT.incomingKg) || !eq(targetBalance?.good_output_kg, 0)) {
    fail('El cambio persistido, turno, PTI o saldo de destino no coincide con el contrato.');
  }
  const logs = [...new Map(scrapLogs.map(log => [Number(log.id), log])).values()];
  const related = logs.filter(log => log.from_mixture_qr_id === ref.qr || log.to_mixture_qr_id === ref.qr);
  const transition = related.filter(log => log.from_mixture_qr_id === source.qr && log.to_mixture_qr_id === ref.qr &&
    log.category === 'MEZCLA_NUEVA' && Number(log.transition_id) > 0 && eq(log.estimated_weight_kg, 12.5));
  if (transition.length !== 1 || related.length !== 1 || !Number.isSafeInteger(Number(transition[0].id))) {
    fail('No se confirmó un único registro de transición entrante con 12.5 kg.');
  }
  if (!eq(CONTRACT.pieces * CONTRACT.unitKg + CONTRACT.operationalScrapKg, CONTRACT.incomingKg) ||
      CONTRACT.rackPieces.reduce((a, b) => a + b, 0) !== CONTRACT.pieces) fail('Contrato sintético incoherente.');
  const pendingIds = related.filter(log => log.actual_weight_kg == null).map(log => Number(log.id));
  return Object.freeze({ status: 'BLOCKED', pendingScrapIds: pendingIds,
    blockers: [
      ...(pendingIds.length ? ['PENDING_TRANSITION_SCRAP_REQUIRES_SHIFT_RECONCILIATION'] : []),
      'UI_INGRESS_ESTIMATED_SCRAP_PREVENTS_AUTOMATIC_COMPLETION',
    ], contract: CONTRACT });
}

module.exports = { CONTRACT, assessDestinationClose };
