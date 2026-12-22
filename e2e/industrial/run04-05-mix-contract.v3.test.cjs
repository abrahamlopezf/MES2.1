'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMixPlan, verifyMixReadbacks } = require('./run04-05-mix-contract.v3.cjs');
const { verifyOrder, ORDER_REASON_PLACEHOLDER } = require('./run04-05-odc-ui.v3.cjs');
const { loadRunApprover, assertRunApprover } = require('./run04-05-mix-approval.v3.cjs');

const key = 'b1544e7d-5adc-43d4-8903-5ab22578b5ae';
test('order reason matches compact and desktop UI labels', () => {
  assert.match('Especifica el motivo, máquina o justificación del consumo...', ORDER_REASON_PLACEHOLDER);
  assert.match('Especifica el motivo, máquina, proceso o justificación del consumo...', ORDER_REASON_PLACEHOLDER);
});
function chain() {
  const materialIds = [11, 12, 13, 14, 15, 16];
  const machines = { sourceExtruderId: 2, destinationExtruderId: 4, sourceExtruderCode: 'EXT-02', destinationExtruderCode: 'EXT-04' };
  return { parent: { chainVersion: 3, document: { status: 'SEALED', extensionEvidence: {
    guards: { before: 60, after: 60 },
    references: machines,
    scenarios: { run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 30, formulaCode: 'TEST_ONLY_C',
      ptiProductId: 40, materialIds } },
    fixtureCatalog: { fixtureNamespace: 'TEST_ONLY:CATALOG', run06: { ...machines, formula: { batch_size_kg: 500 } } },
    insertedRecordIds: { formulaIds: [28, 29, 30], ptiProductIds: [38, 39, 40], materialIds },
  } } } };
}
function evidence(plan) {
  const inputs = ['W1','W2','W3','W4','W5','W6'].map(qr_code => ({ qr_code, quantity: 500 / 6 }));
  const rows = Array.from({ length: plan.containerCount }, (_, i) => ({
    id: 100 + i, status: 'EN_ESPERA', extruder_id: 2, formula_id: 30, shift_session_id: 9, container_remaining_quantity_kg: 500 / plan.containerCount,
    output_pti_product_id: 40, output_pti_color: 'AZUL', consumption_order_qr_id: 'C' + i,
  }));
  const traces = rows.map((row, i) => ({ scanned_code: row.consumption_order_qr_id,
    traceable_item: { id: 200 + i, item_type: 'PREPARED_MIX', quantity_current: 500 / plan.containerCount },
    traceability_links: { parents: inputs.map(input => ({ qrId: input.qr_code, link_type: 'PREPARACION_FORMULA',
      quantity: String(input.quantity / plan.containerCount), quantity_generated: 500 / plan.containerCount })) } }));
  return { plan, rows, traces, inputs, sessionId: 9, approverId: 12, actorId: 13,
    approval: { temporary: true, approver_user_id: 12, actor_user_id: 13 } };
}
test('isolated one- and two-container plans bind only to the sealed catalog', () => {
  const a = makeMixPlan({ runId: 'RUN-04', executionKey: key, chain: chain() });
  const b = makeMixPlan({ runId: 'RUN-05', executionKey: key, chain: chain() });
  assert.equal(a.containerCount, 1);
  assert.equal(b.containerCount, 2);
  assert.notEqual(a.fixtureNamespace, b.fixtureNamespace);
  assert.equal(verifyMixReadbacks(evidence(a)).containers[0].balanceKg, 500);
  assert.deepEqual(verifyMixReadbacks(evidence(b)).containers.map(c => c.balanceKg), [250, 250]);
});
test('reject invalid identity, damaged guard and wrong sealed material', () => {
  const invalid = chain();
  invalid.parent.document.extensionEvidence.guards.after = 59;
  assert.throws(() => makeMixPlan({ runId: 'RUN-04', executionKey: key, chain: invalid }));
  assert.throws(() => makeMixPlan({ runId: 'RUN-04', executionKey: 'bad', chain: chain() }));
  const wrong = chain();
  wrong.parent.document.extensionEvidence.insertedRecordIds.materialIds = [99,12,13,14,15,16];
  assert.throws(() => makeMixPlan({ runId: 'RUN-04', executionKey: key, chain: wrong }));
});
test('reject duplicate containers, missing genealogy, incorrect balance or self-approval', () => {
  const plan = makeMixPlan({ runId: 'RUN-05', executionKey: key, chain: chain() });
  for (const mutate of [
    e => { e.rows[1].id = e.rows[0].id; },
    e => { e.traces[0].traceability_links.parents.pop(); },
    e => { e.rows[0].container_remaining_quantity_kg = 249; },
    e => { e.rows[0].status = 'ACTIVA'; },
    e => { e.rows[0].extruder_id = 999; },
    e => { e.approverId = e.actorId; },
  ]) {
    const value = evidence(plan); mutate(value);
    assert.throws(() => verifyMixReadbacks(value));
  }
});
test('order verification requires exact fulfilled lot, distinct child QR and quantity', () => {
  const receipts = Array.from({ length: 6 }, (_, i) => ({ materialId: i + 1, lot: { id: i + 11 }, quantity: 10 + i }));
  const order = { uuid: key, notes: 'TEST_ONLY NS', status: 'SURTIDA', items: receipts.map((r, i) => ({
    id: i + 21, material_id: r.materialId, lote_id: r.lot.id, requested_quantity: r.quantity,
    fulfilled_quantity: r.quantity, child_qr: { qr_code: 'W' + i },
  })) };
  assert.equal(Object.keys(verifyOrder(order, receipts, 'NS', true)).length, 6);
  order.items[1].child_qr.qr_code = 'W0';
  assert.throws(() => verifyOrder(order, receipts, 'NS', true));
  order.items[1].lote_id = 999;
  assert.throws(() => verifyOrder(order, receipts, 'NS', true));
});
test('approval is scoped to RUN-04/05 and must use a distinct sealed global actor', () => {
  assert.throws(() => loadRunApprover('RUN-99'), { code: 'RUN04_05_APPROVER_SCOPE_INVALID' });
  const approver = { role: 'ADMIN_GENERAL', userId: 12, username: 'TEST_ONLY', password: require('node:crypto').randomUUID() };
  assert.equal(assertRunApprover(approver, 13), true);
  assert.throws(() => assertRunApprover(approver, 12));
  assert.throws(() => assertRunApprover({ ...approver, role: 'ADMIN_ALM' }, 13));
});
