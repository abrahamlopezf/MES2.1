'use strict';

// Offline binding only. The sealed RUN-06 C recipe explicitly allows EXT-04.
// No catalog writes, machine changes, network calls or operational mutations.
const { assertEmptyStock } = require('./run09-ui-preconditions.v1.cjs');
const { readAndVerifyExtensionChainV3 } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');

function readAlternateChain(instanceId) {
  return readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: instanceId });
}

function assertAlternateBinding(chain, binding, evidence) {
  const e = chain?.document?.extensionEvidence, s = e?.scenarios?.run06;
  requireCondition(chain?.chainVersion === 3 && chain?.document?.status === 'SEALED' &&
    e?.guards?.before === 60 && e?.guards?.after === 60 && evidence?.chainSha256 === chain.fileSha256 &&
    binding?.executionKey === e.references.executionKey &&
    binding?.namespace === `TEST_ONLY:TF-RUN-09-${e.references.executionKey}` &&
    Number(binding?.extruderId) === Number(e.references.destinationExtruderId) &&
    Number(binding?.ptiProductId) === Number(s?.ptiProductId) && binding?.ptiCode === s?.ptiCode,
  'PERSISTED_BINDING_MISMATCH');
  return binding;
}

function requireCondition(condition, code) {
  if (!condition) throw Object.assign(new Error(`RUN-09 alternate source refused: ${code}`), { code });
}

function bindAlternateRun09({ chain, live, executionKey, exclusiveLease } = {}) {
  const e = chain?.document?.extensionEvidence;
  const s = e?.scenarios?.run06;
  const f = e?.fixtureCatalog?.run06?.formula;
  const p = e?.fixtureCatalog?.run06?.pti;
  const r = e?.references;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  requireCondition(chain?.chainVersion === 3 && chain?.version === 3 && chain?.document?.status === 'SEALED' &&
    e?.guards?.before === 60 && e?.guards?.after === 60 && /^[a-f0-9]{64}$/i.test(chain?.fileSha256 || '') &&
    uuid.test(String(executionKey || '')) && exclusiveLease === 'RUN-09', 'SEAL_OR_LEASE_INVALID');
  const matrix = (e.insertedRecords?.matrices || []).filter(m => Number(m.formula_id) === Number(s?.formulaId));
  const ids = (s?.materialIds || []).map(Number);
  requireCondition(s?.status === 'FIXTURE_ONLY_NOT_EXECUTED' && f?.code === s.formulaCode &&
    f?.extruder_assignment_mode === 'FIXED' && f?.allowedExtruderMachineNumbers?.includes(4) &&
    Number(f?.batch_size_kg) === 500 && p?.code === s.ptiCode && p?.formulaCode === s.formulaCode &&
    p?.color === 'AZUL' && p?.unit_weight_includes_spool_tare === true &&
    Math.abs(Number(p?.unit_weight_kg) - Number(p?.empty_spool_weight_kg) - 0.9) < 0.00001 &&
    ids.length === 6 && new Set(ids).size === 6 && ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    matrix.some(m => Number(m.extruder_id) === Number(r?.destinationExtruderId) && m.is_allowed === true), 'CATALOG_INCOMPATIBLE');
  const machine = live?.machine;
  requireCondition(machine?.code === 'EXT-04' && Number(machine.id) === Number(r.destinationExtruderId) &&
    machine.status === 'ACTIVE' && machine.pti_ingress_destination === 'TELARES_ROLLO' &&
    live?.queue && !live.queue.active && !(live.queue.waiting || []).length && !(live.queue.paused || []).length &&
    Number(live.queue.machine?.id) === Number(machine.id), 'MACHINE_NOT_AVAILABLE');
  requireCondition(live?.formula?.code === s.formulaCode && Number(live.formula.id) === Number(s.formulaId) &&
    live.formula.is_active === true && live.formula.extruder_assignment_mode === 'FIXED' &&
    (live.formula.allowed_extruders || []).map(Number).includes(Number(r.destinationExtruderId)) &&
    live?.pti?.code === s.ptiCode && Number(live.pti.id) === Number(s.ptiProductId) &&
    Number(live.pti.formula_id) === Number(s.formulaId) && live.pti.is_active === true &&
    Math.abs(Number(live.pti.net_unit_weight_kg) - 0.9) < 0.00001, 'LIVE_CATALOG_MISMATCH');
  // These fixtures are shared with RUN-06. Previously consumed lots are safe
  // only when the complete stock readback proves zero available quantity.
  const stock = live?.stock;
  const groups = live?.queueGroups;
  const queueRows = Array.isArray(groups) ? groups.flatMap(g => [g.active, ...(g.waiting || []), ...(g.paused || [])].filter(Boolean)) : null;
  requireCondition(live?.completeStockReadback === true && live?.completeQueueReadback === true &&
    Array.isArray(queueRows) && groups.some(g => Number(g.machine?.id) === Number(machine.id)) &&
    !queueRows.some(q => Number(q.formula_id) === Number(s.formulaId)) &&
    Array.isArray(stock) && stock.length === ids.length && new Set(stock.map(x => Number(x.materialId))).size === ids.length &&
    stock.every(x => ids.includes(Number(x.materialId)) && Array.isArray(x.lots) && Array.isArray(x.inventory)), 'SHARED_FIXTURE_NOT_FRESH');
  for (const row of stock) {
    assertEmptyStock(row.materialId, row.lots, row.inventory);
    requireCondition(row.lots.every(lot => lot.available_amount != null && Number(lot.available_amount) === 0), 'SHARED_FIXTURE_NOT_FRESH');
  }
  return Object.freeze({ runId: 'RUN-09', namespace: `TEST_ONLY:TF-RUN-09-${executionKey}`,
    chainFileSha256: chain.fileSha256, extruderId: Number(machine.id), formulaId: Number(s.formulaId),
    formulaCode: s.formulaCode, ptiProductId: Number(s.ptiProductId), ptiCode: s.ptiCode,
    materialIds: Object.freeze(ids), color: 'AZUL', batchKg: 500, containerCount: 2,
    containerKg: 250, outputPieces: 200, netUnitKg: 0.9, estimatedScrapKg: 10, remainingKg: 60 });
}

module.exports = { bindAlternateRun09, readAlternateChain, assertAlternateBinding };
