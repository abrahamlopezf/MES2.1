'use strict';

const proofV6 = require('./run12-v6-recovery-proof.cjs');

const PREP_SHA256 = proofV6.REVIEWED_SHA256;
const RECOVERY_V1_SHA256 = proofV6.REVIEWED_RECOVERY_V1_SHA256;
const ODC_UUID = '2515823e-5707-43d9-afbc-2ba411b70090';
const V6_NAMESPACE = 'TEST_ONLY:TF-RUN-12-c82bf86f-c3cf-4a0c-bdde-b005d766b71c';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function fail(message) {
  throw Object.assign(new Error(`RUN-12 V8 recovery refused: ${message}`), {
    code: 'RUN12_V8_RECOVERY_PROOF_INVALID',
  });
}
function normalize(value) { return String(value || '').trim().toUpperCase(); }
function nearKg(value, expected) {
  return Number.isFinite(Number(value)) && Math.abs(Number(value) - Number(expected)) < 0.001;
}
function check(ok, message) { if (!ok) fail(message); }

function assertFreshOperationPlan({ plan, operationKey, v8Document, prior } = {}) {
  const key = String(operationKey || '').toUpperCase();
  const namespace = `TEST_ONLY:TF-RUN-12-${key}`;
  check(UUID.test(key) && plan?.runId === 'RUN-12' && String(plan.executionKey || '').toUpperCase() === key &&
    key !== String(prior?.v6ExecutionKey || '').toUpperCase() &&
    key !== String(v8Document?.catalog?.executionKey || '').toUpperCase() &&
    plan.fixtureNamespace === namespace && plan.namespace === namespace &&
    plan.catalogNamespace === v8Document?.catalog?.namespace &&
    String(plan.source?.formulaCode || '').startsWith('F-EXT-CUSTOM-TESTONLY-V8-') &&
    plan.source?.formulaCode === v8Document?.catalog?.formulaCode &&
    plan.source?.ptiCode === v8Document?.catalog?.ptiCode &&
    Number(plan.source?.formulaId) === Number(v8Document?.inserted?.formulas?.[0]?.id) &&
    Number(plan.source?.ptiProductId) === Number(v8Document?.inserted?.pti_products?.[0]?.id) &&
    Number(plan.source?.batchSizeKg) === 500 && Number(plan.extruderId) === Number(v8Document?.references?.extruderId) &&
    Array.isArray(plan.references?.materialIds) && plan.references.materialIds.length === 6 &&
    plan.references.materialIds.every((id, i) => Number(id) === Number(v8Document?.catalog?.materials?.[i]?.materialId)),
  'operation key, V8 formula or namespace is not a fresh binding over the sealed V8 catalog');
  return plan;
}

function verifyPreviousJournals({ prepBytes, prepSeal, recoveryV1Bytes, recoveryV1Seal,
  expectedV6ChainSha256, expectedInstanceId, expectedMaterialIds } = {}) {
  check(Buffer.isBuffer(prepBytes) && Buffer.isBuffer(recoveryV1Bytes), 'protected prior journals are required');
  check(/^[a-f0-9]{64}$/i.test(String(expectedV6ChainSha256 || '')) && UUID.test(String(expectedInstanceId || '')),
    'sealed V6 parent hash and industrial instance identity are required');
  const prepRaw = prepBytes.toString('utf8');
  const recoveryRaw = recoveryV1Bytes.toString('utf8');
  check(proofV6.hash(prepBytes) === PREP_SHA256 && String(prepSeal || '').trim().toLowerCase() === PREP_SHA256,
    'original preparation hash or sidecar differs');
  check(proofV6.hash(recoveryV1Bytes) === RECOVERY_V1_SHA256 &&
    String(recoveryV1Seal || '').trim().toLowerCase() === RECOVERY_V1_SHA256,
  'first recovery hash or sidecar differs');

  const start = JSON.parse(prepRaw.trim().split(/\r?\n/)[0]);
  const v6Key = String(start.executionKey || '');
  check(UUID.test(v6Key) && V6_NAMESPACE.endsWith(v6Key), 'original V6 execution key differs from the approved checkpoint');
  const v6Namespace = `TEST_ONLY:TF-RUN-12-${v6Key}`;
  check(v6Namespace === V6_NAMESPACE, 'original V6 namespace differs from the approved checkpoint');
  check(Array.isArray(expectedMaterialIds), 'sealed V8 material IDs are required');
  const ids = expectedMaterialIds.map(Number);
  check(ids.length === 6 && new Set(ids).size === 6, 'six sealed V8 material IDs are required');

  const expected = { namespace: v6Namespace, executionKey: v6Key,
    chainSha256: expectedV6ChainSha256, instanceId: expectedInstanceId, materialIds: ids };
  const prep = proofV6.assertJournal(prepRaw, prepSeal, expected);
  proofV6.assertV1RecoveryJournal(recoveryRaw, recoveryV1Seal, {
    namespace: v6Namespace, instanceId: expectedInstanceId,
    chainSha256: expectedV6ChainSha256, orderUuid: ODC_UUID,
  });
  check(prep.orderUuid === ODC_UUID && prep.receipts.length === 6 &&
    new Set(Object.values(prep.childQrs).map(normalize)).size === 6,
  'prior journals do not establish the exact fulfilled order and six distinct child identities');
  const receipts = prep.receipts.map((row) => ({ ...row,
    materialId: Number(row.materialId), lotId: Number(row.lotId), quantity: Number(row.quantity),
    unitId: Number(row.unitId), receiptQr: String(row.qrCode || ''),
    childQr: String(prep.childQrs[row.materialId] || ''),
  }));
  check(receipts.every(row => row.receiptQr && UUID.test(v6Key) && row.childQr),
    'journal receipt or fulfilled child identities are incomplete');
  return Object.freeze({
    prepSha256: PREP_SHA256,
    recoveryV1Sha256: RECOVERY_V1_SHA256,
    v6ChainSha256: expectedV6ChainSha256,
    instanceId: expectedInstanceId,
    odcUuid: ODC_UUID,
    odcNamespace: v6Namespace,
    v6ExecutionKey: v6Key,
    requesterId: Number(prep.pre.supervisorUserId),
    receipts: Object.freeze(receipts.map(Object.freeze)),
    childQrs: Object.freeze({ ...prep.childQrs }),
    originalContainerBatchId: Number(prep.batches[1].batchId),
  });
}

function assertRecipeMatchesJournal({ ingredients, prior } = {}) {
  check(Array.isArray(ingredients) && ingredients.length === 6 && prior?.receipts?.length === 6,
    'six V8 ingredients and six journaled receipts are required');
  const ids = ingredients.map(row => Number(row.materialId ?? row.material_id));
  check(ids.every(Number.isSafeInteger) && ids.every(id => id > 0) && new Set(ids).size === 6,
    'V8 recipe material identities must be six distinct positive IDs');
  const normalizedRows = ingredients.map(row => ({
    materialId: Number(row.materialId ?? row.material_id),
    quantity: Number(row.quantity),
    percentage: Number(row.percentage),
    unit: String(row.unit || '').toUpperCase(),
  }));
  check(normalizedRows.every(row => Number.isFinite(row.quantity) && row.quantity > 0 &&
    Number.isFinite(row.percentage) && row.percentage > 0 && row.unit === 'KG') &&
    nearKg(normalizedRows.reduce((sum, row) => sum + row.quantity, 0), 500) &&
    nearKg(normalizedRows.reduce((sum, row) => sum + row.percentage, 0), 100),
  'V8 recipe must preserve six positive KG quantities totaling 500 kg and explicit percentages totaling 100');
  const receipts = new Map(prior.receipts.map(row => [Number(row.materialId), row]));
  check(receipts.size === 6 && normalizedRows.every(row => {
    const receipt = receipts.get(row.materialId);
    return receipt && nearKg(row.quantity, receipt.quantity) && receipt.childQr && receipt.receiptQr;
  }), 'V8 recipe material IDs or quantities differ from the already fulfilled ODC');
  return Object.freeze(normalizedRows.map(Object.freeze));
}

function assertFifoBinding({ recipe, childQrByMaterial } = {}) {
  check(Array.isArray(recipe?.items) && recipe.items.length === 6 && childQrByMaterial &&
    Object.keys(childQrByMaterial).length === 6, 'live six-item recipe and exact ODC child map are required');
  for (const row of recipe.items) {
    const materialId = Number(row.materialId), quantity = Number(row.quantity);
    const candidates = (Array.isArray(row.item?.fifo_qrs) ? row.item.fifo_qrs : []).filter(candidate =>
      Number(candidate.material_id || materialId) === materialId &&
      Number(candidate.amount || candidate.available_amount) >= quantity &&
      String(candidate.qr_code || candidate.qr || '').trim());
    const first = candidates[0];
    check(candidates.length > 0 && normalize(first.qr_code || first.qr) === normalize(childQrByMaterial[materialId]) &&
      Number(first.amount || first.available_amount) >= quantity,
    'backend FIFO does not select the exact fulfilled ODC child with the required balance');
  }
  return true;
}

function verifySurtidaOrder({ order, ingredients, prior, traceReadbacks } = {}) {
  const recipe = assertRecipeMatchesJournal({ ingredients, prior });
  check(order?.uuid === ODC_UUID && order?.status === 'SURTIDA' &&
    String(order.notes || '').includes(prior.odcNamespace) && Number(order.requested_by) === Number(prior.requesterId) &&
    Array.isArray(order.items) && order.items.length === 6 &&
    Array.isArray(traceReadbacks) && traceReadbacks.length === 6,
  'the exact previously fulfilled V6 ODC must remain SURTIDA with six lines');
  const byMaterial = new Map(prior.receipts.map(row => [Number(row.materialId), row]));
  const children = Object.create(null);
  for (const ingredient of recipe) {
    const priorReceipt = byMaterial.get(ingredient.materialId);
    const orderLines = order.items.filter(row => Number(row.material_id) === ingredient.materialId);
    check(orderLines.length === 1, 'ODC material identity is missing or duplicated');
    const line = orderLines[0];
    const childQr = String(line.child_qr?.qr_code || line.child_qr?.industrialCode || '');
    check(Number(line.lote_id) === priorReceipt.lotId && Number(line.unit_id) === Number(priorReceipt.unitId) &&
      nearKg(line.requested_quantity, ingredient.quantity) &&
      nearKg(line.fulfilled_quantity, ingredient.quantity) && normalize(childQr) === normalize(priorReceipt.childQr),
    'fulfilled ODC line, child QR, lot, or quantity differs from the protected journal');
    const matches = traceReadbacks.filter(row => normalize(row?.scanned_code) === normalize(childQr));
    check(matches.length === 1, 'each ODC child QR must have exactly one authenticated traceability readback');
    const trace = matches[0], item = trace.traceable_item;
    const areaId = Number(item?.current_area?.id);
    const parents = trace.traceability_links?.parents;
    const parent = Array.isArray(parents) && parents.length === 1 ? parents[0] : null;
    const receptionMoves = (trace.movements || []).filter(row => row.movement_type === 'RECEPCION_AREA');
    check(item?.item_type === 'RAW_MATERIAL_LOT' && item?.status === 'EN_PROCESO' &&
      Number(item?.material_id) === ingredient.materialId && normalize(item?.unit) === 'KG' &&
      nearKg(item?.quantity_initial, ingredient.quantity) && nearKg(item?.quantity_current, ingredient.quantity) &&
      item?.current_area?.code === 'EXTRUSION' && item?.reference_folio === order.order_number &&
      parent?.qrId === priorReceipt.receiptQr && parent?.link_type === 'DIVISION' &&
      nearKg(Number.parseFloat(String(parent.quantity || '').split(' ')[0]), ingredient.quantity) &&
      nearKg(parent.quantity_generated, ingredient.quantity) && nearKg(parent.scrap_quantity, 0) &&
      receptionMoves.length === 1 && nearKg(receptionMoves[0].quantity, ingredient.quantity) &&
      nearKg(receptionMoves[0].balance_after, ingredient.quantity) && receptionMoves[0].to_area?.code === 'EXTRUSION',
    'persisted child WIP balance, state, area, division genealogy, or receipt movement differs');
    children[ingredient.materialId] = childQr;
  }
  check(new Set(Object.values(children).map(normalize)).size === 6 &&
    traceReadbacks.every(row => Object.hasOwn(children, String(row?.traceable_item?.material_id))),
  'six distinct child identities must cover the exact six recipe materials');
  return Object.freeze({ orderUuid: ODC_UUID, namespace: prior.odcNamespace,
    children: Object.freeze(children), ingredients: recipe });
}

function assertNoRepeatOperations(events) {
  check(Array.isArray(events) && !events.some(event =>
    ['RECEIPT', 'ODC_CREATE', 'ODC_START', 'ODC_SCAN', 'ODC_FULFILL'].includes(String(event?.operation || '').toUpperCase()) ||
    /^(?:ODC_CREATE|ODC_START|ODC_SCAN|ODC_FULFILL)(?:_|$)/.test(String(event?.event || '').toUpperCase()) ||
    /^(?:UI_)?WRITE_DISPATCH_ARMED$/.test(String(event?.event || '')) &&
      ['RECEIPT', 'ODC'].some(kind => String(event.operation || '').toUpperCase().startsWith(kind))),
  'recovery v2 must never repeat receipt or ODC writes');
  return true;
}

module.exports = { PREP_SHA256, RECOVERY_V1_SHA256, ODC_UUID, V6_NAMESPACE,
  assertFreshOperationPlan, verifyPreviousJournals, assertRecipeMatchesJournal,
  assertFifoBinding, verifySurtidaOrder, assertNoRepeatOperations };
