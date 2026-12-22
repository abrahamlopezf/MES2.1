'use strict';

const { canonicalJson } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');

function check(condition, code) {
  if (!condition) throw Object.assign(new Error(`RUN-01 refused: ${code}.`), { code });
}
const id = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const kg = (value) => Number(Number(value).toFixed(3));

function assertScenario(chain, instanceId) {
  const d = chain?.document, s = d?.scenario, c = d?.catalog, m = s?.measurements;
  check(d?.version === 5 && d.status === 'SEALED' && d.target?.instanceId === instanceId &&
    d.target?.database === 'sistema_enterprise_qa_industrial_disposable' && d.guards?.before === 60 &&
    d.guards?.after === 60 && /^[a-f0-9]{64}$/i.test(chain.fileSha256), 'SEAL_INVALID');
  check(s.namespace === `TEST_ONLY:TF-RUN-01-${s.executionKey}` &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(s.executionKey) &&
    s.materialIds?.length === 6 && s.materialIds.every(id) && new Set(s.materialIds.map(Number)).size === 6 &&
    ['formulaId','ptiProductId','bomId','bomItemId','loomId','extruderId','subareaId','unitId'].every((k) => id(s[k])) &&
    c?.formulaCode === s.formulaCode && c.ptiCode === s.ptiCode && c.bomCode === s.bomCode && c.loomCode === s.loomCode &&
    c.color === 'AZUL' && canonicalJson(c.route) === canonicalJson(['TELARES','LAMINADO','CORTE']), 'CATALOG_INVALID');
  const r = m?.rackIngress, close = m?.rollClose, drain = m?.drain;
  check(m?.provenance === 'TEST_ONLY_SYNTHETIC' && m.physicalEvidence === false &&
    r?.physicalEvidence === false && Number(r.quantitySpools) === 8 && Number(r.ptiNetMaterialWeightKg) === 0.9 &&
    Number(r.ptiNetMaterialTotalKg) === 7.2 && Number(r.rackGrossWeightKg) - Number(r.rackTareWeightKg) === 8 &&
    close?.physicalEvidence === false && Number(close.outputQuantity) === 1 && Number(close.outputMeters) === 100 &&
    Number(close.outputWeightKg) === 6.5 && Number(close.scrapWeightKg) === 0 &&
    Number(close.inputNetKg) === 7.2 && Number(close.remainingWipKg) === 0.7 &&
    drain?.physicalEvidence === false && drain.provenance === 'TEST_ONLY_SYNTHETIC' &&
    Number(drain.pieces) === 547 && Number(drain.netWeightKg) === 492.3 &&
    Number(drain.estimatedScrapWeightKg) === 0.5 && Number(drain.remainingKg) === 0 &&
    Number(drain.rackCount) === 6 && Number(drain.rackCapacityPieces) === 100 &&
    kg(500 - 7.2 - 492.3 - 0.5) === 0 && kg(7.2 - 6.5 - 0.7) === 0, 'MEASUREMENT_INVALID');
  check(Array.isArray(c.materials) && c.materials.length === 6 &&
    c.materials.reduce((sum, row) => sum + Number(row.quantity), 0) === 500 &&
    c.materials.every((row) => String(row.internalCode).startsWith('MP-TEST-ONLY-')), 'RECIPE_INVALID');
  return s;
}

function assertExclusiveShift(groups, racks, sessionId, machineId, queueId = null, rackIds = []) {
  check(Array.isArray(groups) && Array.isArray(racks) && id(sessionId) && id(machineId), 'SHIFT_READBACK_INVALID');
  const ownRacks = new Set(rackIds.map(Number));
  const live = groups.flatMap((g) => [g.active, ...(g.waiting || []), ...(g.paused || [])]
    .filter(Boolean).map((q) => ({ q, machineId: Number(g.machine?.id) })));
  check(live.every(({ q, machineId: machine }) => queueId != null && Number(q.id) === Number(queueId) &&
    machine === Number(machineId) && Number(q.shift_session_id) === Number(sessionId)), 'OTHER_LIVE_QUEUE');
  check(racks.every((r) => r.custody_shift_session_id == null ||
    (Number(r.custody_shift_session_id) === Number(sessionId) && ownRacks.has(Number(r.id)))), 'OTHER_RACK_CUSTODY');
  return true;
}

function assertMass(balance, good, scrap, remaining) {
  check(Number(balance?.batch_size_kg) === 500 && kg(balance.good_output_kg) === kg(good) &&
    kg(balance.total_scrap_kg) === kg(scrap) && kg(balance.remaining_mixture_kg) === kg(remaining) &&
    kg(good + scrap + remaining) === 500, 'MASS_MISMATCH');
  return true;
}

function assertFinishedRoll(s, roll, backflush) {
  check(id(roll?.id) && Number(roll.run_id) > 0 && Number(roll.meters) === 100 &&
    Number(roll.weight_kg) === 6.5 && Number(roll.loom_id) === Number(s.loomId) &&
    Array.isArray(backflush) && backflush.length > 0, 'ROLL_READBACK_INVALID');
  return true;
}

module.exports = { assertScenario, assertExclusiveShift, assertMass, assertFinishedRoll, check, kg };
