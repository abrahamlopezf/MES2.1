'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyChangeoverReadback } = require('./run07-changeover-readback.v1.cjs');

function fixture() {
  const binding = { references: { activeQueue: { id: 1, qr: 'A' }, waitingQueue: { id: 2, qr: 'B', formulaId: 5 } },
    changeover: { measurements: { purgeWeightKg: 1.25, remnantWeightKg: 60 },
      massBalance: { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60 } } };
  const transition = { id: 7, from_queue_id: 1, to_queue_id: 2, from_mixture_qr: 'A', to_mixture_qr: 'B',
    purge_weight_kg: 1.25, remnant_weight_kg: 60, notes: 'Purgante pesado: 1.250 kg. | Remanente pesado: 60.000 kg (saldo digital previo: 60.000 kg).' };
  const inline = { id: 10, from_mixture_qr_id: 'A', to_mixture_qr_id: null, transition_id: null,
    category: 'OPERATIVA', reason: 'DESPERDICIO_OPERATIVO', estimated_weight_kg: 10, actual_weight_kg: null };
  const incoming = { id: 11, from_mixture_qr_id: 'A', to_mixture_qr_id: 'B', transition_id: 7,
    category: 'MEZCLA_NUEVA', reason: 'PURGA_TRANSICION_ESTIMADA', estimated_weight_kg: 12.5, actual_weight_kg: null, transition };
  const persisted = { queues: [{ id: 1, status: 'CANCELADA', container_remaining_quantity_kg: 60 },
    { id: 2, status: 'ACTIVA', formula_id: 5 }], transition, transitionLogs: [incoming] };
  const sourceMassBalance = { batch_size_kg: 250, good_output_kg: 180, total_scrap_kg: 22.5, remaining_mixture_kg: 60,
    unexplained_variance_kg: -12.5, production_entries: [{ id: 21, rack_id: 31, queue_id: 1, pieces: 100, net_weight_kg: 90 },
      { id: 22, rack_id: 32, queue_id: 1, pieces: 100, net_weight_kg: 90 }] };
  const targetMassBalance = { batch_size_kg: 250, estimated_scrap_kg: 12.5, good_output_kg: 0, remaining_mixture_kg: 237.5,
    scrap_records_count: 1, unexplained_variance_kg: 0 };
  return { binding, input: { persisted, sourceLogs: [inline, incoming], sourceMassBalance, targetMassBalance } };
}
test('known projection defect remains PARTIAL with independent source evidence', () => {
  const { binding, input } = fixture();
  const verdict = classifyChangeoverReadback(input, binding);
  assert.equal(verdict.status, 'PARTIAL');
  assert.equal(verdict.source.attributedScrapKg, 10);
  assert.equal(verdict.source.apiScrapKg, 22.5);
  assert.equal(input.sourceMassBalance.total_scrap_kg, 22.5);
});
test('corrected projection passes, unrelated discrepancies remain unconfirmed', () => {
  const { binding, input } = fixture();
  input.sourceMassBalance.total_scrap_kg = 10;
  input.sourceMassBalance.unexplained_variance_kg = 0;
  assert.equal(classifyChangeoverReadback(input, binding).status, 'PASS');
  for (const mutate of [x => x.sourceMassBalance.total_scrap_kg = 23, x => x.sourceMassBalance.production_entries[1].rack_id = 31,
    x => x.sourceLogs[0].estimated_weight_kg = 9, x => x.targetMassBalance.remaining_mixture_kg = 237,
    x => x.persisted.queues[0].status = 'ACTIVA', x => x.sourceLogs.push({ id: 99 })]) {
    const value = fixture(); mutate(value.input);
    assert.throws(() => classifyChangeoverReadback(value.input, value.binding));
  }
});
