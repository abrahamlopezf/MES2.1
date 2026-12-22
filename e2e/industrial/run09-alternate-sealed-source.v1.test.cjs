'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bindAlternateRun09 } = require('./run09-alternate-sealed-source.v1.cjs');

function sample() {
  const materialIds = [11, 12, 13, 14, 15, 16];
  const scenario = { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 20, formulaCode: 'TEST_ONLY_C',
    ptiProductId: 21, ptiCode: 'TEST_ONLY_PTI', materialIds };
  const formula = { code: scenario.formulaCode, extruder_assignment_mode: 'FIXED',
    allowedExtruderMachineNumbers: [2, 4], batch_size_kg: 500 };
  const pti = { code: scenario.ptiCode, formulaCode: scenario.formulaCode, color: 'AZUL',
    unit_weight_includes_spool_tare: true, unit_weight_kg: 1, empty_spool_weight_kg: 0.1 };
  const chain = { chainVersion: 3, version: 3, fileSha256: 'a'.repeat(64), document: { status: 'SEALED',
    extensionEvidence: { guards: { before: 60, after: 60 }, scenarios: { run06: scenario },
      fixtureCatalog: { run06: { formula, pti } }, references: { destinationExtruderId: 4 },
      insertedRecords: { matrices: [{ formula_id: 20, extruder_id: 4, is_allowed: true }] } } } };
  const machine = { id: 4, code: 'EXT-04', status: 'ACTIVE', pti_ingress_destination: 'TELARES_ROLLO' };
  const live = { machine, queue: { machine, active: null, waiting: [], paused: [] },
    formula: { id: 20, code: scenario.formulaCode, is_active: true, extruder_assignment_mode: 'FIXED', allowed_extruders: [2, 4] },
    pti: { id: 21, code: scenario.ptiCode, formula_id: 20, is_active: true, net_unit_weight_kg: 0.9 },
    completeStockReadback: true, completeQueueReadback: true, queueGroups: [{ machine, active: null, waiting: [], paused: [] }],
    stock: materialIds.map(materialId => ({ materialId, lots: [], inventory: [] })) };
  return { chain, live, exclusiveLease: 'RUN-09', executionKey: 'a1234567-1234-4123-8123-123456789abc' };
}

test('sealed alternate uses only the compatible machine and conserves mass', () => {
  const b = bindAlternateRun09(sample());
  assert.equal(b.extruderId, 4);
  assert.equal(b.batchKg, b.containerCount * b.containerKg);
  assert.equal(b.containerKg, b.outputPieces * b.netUnitKg + b.estimatedScrapKg + b.remainingKg);
});

test('rejects a busy machine, incompatible route or missing matrix', () => {
  for (const mutate of [x => { x.live.queue.active = { id: 8 }; },
    x => { x.live.machine.pti_ingress_destination = null; },
    x => { x.chain.document.extensionEvidence.insertedRecords.matrices = []; }]) {
    const x = sample(); mutate(x); assert.throws(() => bindAlternateRun09(x));
  }
});

test('rejects shared stock, competing work, incomplete readbacks and wrong lease', () => {
  for (const mutate of [x => { x.live.stock[0].lots.push({ id: 1 }); },
    x => { x.live.stock[0].inventory.push({ amount: 0 }); },
    x => { x.live.queueGroups.push({ active: { formula_id: 20 } }); },
    x => { x.live.completeStockReadback = false; }, x => { x.exclusiveLease = 'RUN-07'; }]) {
    const x = sample(); mutate(x); assert.throws(() => bindAlternateRun09(x));
  }
});
