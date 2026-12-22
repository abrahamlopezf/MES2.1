'use strict';

const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function requireContract(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'RUN04_05_CONTRACT_INVALID' });
}
function makeMixPlan({ runId, executionKey, chain } = {}) {
  requireContract(['RUN-04', 'RUN-05'].includes(runId) && UUID.test(String(executionKey || '')), 'An exact run and fresh UUID are required.');
  const v3 = chain?.parent || chain;
  const evidence = v3?.document?.extensionEvidence;
  const s = evidence?.scenarios?.run06;
  const catalog = evidence?.fixtureCatalog;
  const ids = evidence?.insertedRecordIds;
  const machines = sealedRun06Machines(v3);
  requireContract(v3?.chainVersion === 3 && v3.document.status === 'SEALED' && evidence?.guards?.before === 60 &&
    evidence?.guards?.after === 60 && s?.status === 'FIXTURE_ONLY_NOT_EXECUTED' && catalog?.run06?.formula?.batch_size_kg === 500 &&
    Number(s.formulaId) === Number(ids?.formulaIds?.[2]) && Number(s.ptiProductId) === Number(ids?.ptiProductIds?.[2]) &&
    Array.isArray(s.materialIds) && s.materialIds.length === 6 && new Set(s.materialIds.map(Number)).size === 6 &&
    s.materialIds.every((id, index) => Number(id) === Number(ids?.materialIds?.[index])),
  'The exact sealed v3 formula and six dedicated catalog materials are required.');
  const key = String(executionKey).toLowerCase();
  const namespace = `TEST_ONLY:TF-${runId}-${key}`;
  const formula = Object.freeze({ formulaId: Number(s.formulaId), formulaCode: s.formulaCode,
    ptiProductId: Number(s.ptiProductId), color: 'AZUL' });
  return Object.freeze({ runId, executionKey: key, fixtureNamespace: namespace, materialNamespace: catalog.fixtureNamespace,
    extruderId: machines.sourceExtruderId, containerCount: runId === 'RUN-04' ? 1 : 2,
    references: Object.freeze({ materialIds: Object.freeze(s.materialIds.map(Number)) }), formula });
}

function verifyMixReadbacks({ plan, rows, traces, inputs, sessionId, approverId, actorId, approval } = {}) {
  requireContract(plan && Array.isArray(rows) && rows.length === plan.containerCount && Array.isArray(traces) &&
    traces.length === plan.containerCount && Array.isArray(inputs) && inputs.length === 6 &&
    new Set(inputs.map(input => String(input.qr_code || '').toUpperCase())).size === 6 &&
    inputs.every(input => String(input.qr_code || '').trim() && Number(input.quantity) > 0) &&
    Math.abs(inputs.reduce((sum, input) => sum + Number(input.quantity), 0) - 500) < 0.0005 && Number(approverId) > 0 &&
    Number(approverId) !== Number(actorId) && approval?.temporary === true &&
    Number(approval.approver_user_id) === Number(approverId) && Number(approval.actor_user_id) === Number(actorId),
  'Persisted distinct approval and container evidence are required.');
  const seen = new Set();
  const containers = rows.map((row, index) => {
    const trace = traces[index];
    const qr = String(row?.consumption_order_qr_id || '');
    const item = trace?.traceable_item;
    const parents = trace?.traceability_links?.parents;
    requireContract(Number(row?.id) > 0 && row.status === 'EN_ESPERA' && Number(row.extruder_id) === plan.extruderId &&
      Number(row.formula_id) === plan.formula.formulaId &&
      Number(row.shift_session_id) === Number(sessionId) && Number(row.container_remaining_quantity_kg) === 500 / plan.containerCount &&
      Number(row.output_pti_product_id) === plan.formula.ptiProductId && String(row.output_pti_color).toUpperCase() === 'AZUL' &&
      qr && !seen.has(qr.toUpperCase()) && trace?.scanned_code?.toUpperCase() === qr.toUpperCase() &&
      item?.item_type === 'PREPARED_MIX' && Number(item.quantity_current) === 500 / plan.containerCount &&
      Array.isArray(parents) && parents.length === 6 && inputs.every(input => parents.filter(parent =>
        String(parent.qrId).toUpperCase() === String(input.qr_code).toUpperCase() && parent.link_type === 'PREPARACION_FORMULA' &&
        Number.isFinite(parseFloat(parent.quantity)) && Number(parent.quantity_generated) === 500 / plan.containerCount).length === 1),
    'A persisted container, balance or genealogy link differs from the run contract.');
    seen.add(qr.toUpperCase());
    return Object.freeze({ queueId: Number(row.id), traceableId: Number(item.id), qr, balanceKg: Number(item.quantity_current) });
  });
  requireContract(new Set(containers.map(row => row.queueId)).size === containers.length &&
    new Set(containers.map(row => row.traceableId)).size === containers.length, 'Container identities must be distinct.');
  for (const input of inputs) {
    const allocated = traces.reduce((sum, trace) => sum + parseFloat(trace.traceability_links.parents.find(parent =>
      String(parent.qrId).toUpperCase() === String(input.qr_code).toUpperCase()).quantity), 0);
    requireContract(Math.abs(allocated - Number(input.quantity)) < 0.0005, 'Input genealogy must reconcile across containers.');
  }
  return Object.freeze({ runId: plan.runId, namespace: plan.fixtureNamespace, status: 'VERIFIED', containers: Object.freeze(containers) });
}

module.exports = { makeMixPlan, verifyMixReadbacks };
