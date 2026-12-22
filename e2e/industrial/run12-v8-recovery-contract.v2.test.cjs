'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ODC_UUID, V6_NAMESPACE, assertRecipeMatchesJournal, verifySurtidaOrder,
  assertFifoBinding, assertFreshOperationPlan, assertNoRepeatOperations } = require('./run12-v8-recovery-contract.v2.cjs');

const MATERIALS = [1923, 1924, 1925, 1926, 1927, 1928];
const QUANTITIES = [250, 75, 60, 50, 40, 25];
function checkpoint() {
  const receipts = MATERIALS.map((materialId, i) => ({ materialId, lotId: 30 + i, quantity: QUANTITIES[i], unitId: 2,
    qrCode: `ALM-0000000${46 + i}`, receiptQr: `ALM-0000000${46 + i}`,
    childQr: `ALM-0000000${46 + i}-SN1` }));
  return { odcUuid: ODC_UUID, odcNamespace: V6_NAMESPACE, requesterId: 20, receipts,
    childQrs: Object.fromEntries(receipts.map(row => [row.materialId, row.childQr])) };
}
function recipe() { return MATERIALS.map((materialId, i) => ({ materialId, quantity: QUANTITIES[i], percentage: QUANTITIES[i] / 5, unit: 'KG' })); }
const opKey = 'b1544e7d-5adc-43d4-8903-5ab22578b5ae';
function liveProof(prior = checkpoint()) {
  const items = prior.receipts.map(row => ({ material_id: row.materialId, lote_id: row.lotId,
    requested_quantity: row.quantity, fulfilled_quantity: row.quantity,
    unit_id: row.unitId,
    child_qr: { qr_code: row.childQr } }));
  const traceReadbacks = prior.receipts.map(row => ({ scanned_code: row.childQr,
    traceable_item: { item_type: 'RAW_MATERIAL_LOT', status: 'EN_PROCESO', material_id: row.materialId,
      quantity_initial: row.quantity, quantity_current: row.quantity, unit: 'KG',
      current_area: { id: 2, code: 'EXTRUSION' }, reference_folio: 'ODC-TEST-12' },
    traceability_links: { parents: [{ qrId: row.qrCode, link_type: 'DIVISION', quantity: `${row.quantity.toFixed(3)} KG`,
      quantity_generated: row.quantity, scrap_quantity: 0 }], children: [] },
    movements: [{ movement_type: 'RECEPCION_AREA', quantity: row.quantity, balance_after: row.quantity,
      to_area: { id: 2, code: 'EXTRUSION' } }] }));
  return { order: { uuid: ODC_UUID, status: 'SURTIDA', notes: `${V6_NAMESPACE}; TEST_ONLY RUN-12 material inputs`,
    requested_by: prior.requesterId, order_number: 'ODC-TEST-12', items }, traceReadbacks };
}

test('V8 recipe matches exact materials and quantities from the fulfilled checkpoint', () => {
  const normalized = assertRecipeMatchesJournal({ ingredients: recipe(), prior: checkpoint() });
  assert.equal(normalized.length, 6);
  assert.equal(normalized.reduce((sum, row) => sum + row.quantity, 0), 500);
  for (const alter of [
    rows => { rows[0].quantity += 1; },
    rows => { rows[5].materialId = rows[4].materialId; },
    rows => { rows[0].unit = 'LB'; },
    rows => { rows[0].unit = undefined; },
    rows => { rows[0].percentage = Infinity; },
    rows => { rows[0].percentage += 1; },
    rows => { rows.pop(); },
  ]) {
    const rows = recipe(); alter(rows);
    assert.throws(() => assertRecipeMatchesJournal({ ingredients: rows, prior: checkpoint() }));
  }
});

test('binds recovery to a fresh operation UUID and distinct V8 namespace', () => {
  const v8Document = { catalog: { executionKey: 'c82bf86f-c3cf-4a0c-bdde-b005d766b71c',
    namespace: 'TEST_ONLY:TF-RUN-12-V8-CATALOG', formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-ABC',
    ptiCode: 'TEST_ONLY_V8_PTI_ABC', materials: MATERIALS.map(materialId => ({ materialId })) },
    inserted: { formulas: [{ id: 80 }], pti_products: [{ id: 81 }] }, references: { extruderId: 5 } };
  const upperKey = opKey.toUpperCase();
  const plan = { runId: 'RUN-12', executionKey: upperKey, namespace: `TEST_ONLY:TF-RUN-12-${upperKey}`,
    fixtureNamespace: `TEST_ONLY:TF-RUN-12-${upperKey}`, catalogNamespace: v8Document.catalog.namespace, extruderId: 5,
    references: { materialIds: MATERIALS }, source: { formulaId: 80, formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-ABC',
      ptiProductId: 81, ptiCode: 'TEST_ONLY_V8_PTI_ABC', batchSizeKg: 500 } };
  assert.equal(assertFreshOperationPlan({ plan, operationKey: opKey, v8Document, prior: checkpoint() }), plan);
  assert.throws(() => assertFreshOperationPlan({ plan: { ...plan, namespace: V6_NAMESPACE, fixtureNamespace: V6_NAMESPACE },
    operationKey: opKey, v8Document, prior: checkpoint() }));
  assert.throws(() => assertFreshOperationPlan({ plan: { ...plan, source: { ...plan.source, formulaCode: 'OTHER' } },
    operationKey: opKey, v8Document, prior: checkpoint() }));
  assert.throws(() => assertFreshOperationPlan({ plan: { ...plan, source: { ...plan.source, ptiCode: 'OTHER' } },
    operationKey: opKey, v8Document, prior: checkpoint() }));
  assert.throws(() => assertFreshOperationPlan({ plan, operationKey: checkpoint().receipts[0].childQr,
    v8Document, prior: checkpoint() }));
  assert.throws(() => assertFreshOperationPlan({ plan, operationKey: v8Document.catalog.executionKey,
    v8Document, prior: checkpoint() }));
});

test('accepts the already SURTIDA order only with complete raw-material WIP and genealogy readbacks', () => {
  const prior = checkpoint(), proof = liveProof(prior);
  const result = verifySurtidaOrder({ ...proof, ingredients: recipe(), prior });
  assert.equal(result.orderUuid, ODC_UUID);
  assert.equal(Object.keys(result.children).length, 6);
  for (const alter of [
    p => { p.order.status = 'PREPARANDO'; },
    p => { p.order.items[0].fulfilled_quantity = 249; },
    p => { p.order.items[0].unit_id = 999; },
    p => { p.order.items[0].child_qr.qr_code = 'OTHER-QR'; },
    p => { p.traceReadbacks[0].traceable_item.item_type = 'WIP'; },
    p => { p.traceReadbacks[0].traceable_item.quantity_current = 249; },
    p => { p.traceReadbacks[0].traceability_links.parents[0].qrId = 'OTHER-PARENT'; },
    p => { p.traceReadbacks[0].movements[0].movement_type = 'TRANSFERENCIA_AREA'; },
  ]) {
    const candidate = structuredClone(proof); alter(candidate);
    assert.throws(() => verifySurtidaOrder({ ...candidate, ingredients: recipe(), prior }));
  }
});

test('requires backend FIFO to select the exact fulfilled ODC children with full ingredient balances', () => {
  const prior = checkpoint();
  const recipeItems = recipe().map((row, i) => ({ ...row, item: { fifo_qrs: [{ material_id: row.materialId,
    qr_code: prior.receipts[i].childQr, amount: row.quantity }] } }));
  assert.equal(assertFifoBinding({ recipe: { items: recipeItems }, childQrByMaterial: prior.childQrs }), true);
  for (const mutate of [
    rows => { rows[0].item.fifo_qrs[0].qr_code = 'OTHER'; },
    rows => { rows[1].item.fifo_qrs[0].amount = rows[1].quantity - 1; },
    rows => { rows[2].item.fifo_qrs = []; },
  ]) {
    const rows = structuredClone(recipeItems); mutate(rows);
    assert.throws(() => assertFifoBinding({ recipe: { items: rows }, childQrByMaterial: prior.childQrs }));
  }
});

test('recovery journal contract excludes receipt and ODC repeats', () => {
  assert.equal(assertNoRepeatOperations([{ event: 'RECOVERY_PREFLIGHT' }, { event: 'MIX_POST_ARMED' }]), true);
  for (const event of [
    { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RECEIPT' },
    { event: 'ODC_CREATE_ARMED' },
    { event: 'RECOVERY_WRITE', operation: 'ODC_SCAN' },
  ]) assert.throws(() => assertNoRepeatOperations([event]));
});
