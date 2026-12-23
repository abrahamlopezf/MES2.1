'use strict';

const crypto = require('node:crypto');

const FORMAT = 'traceflow-industrial-run11-partial-consumption';
const FORMAT_VERSION = 2;
const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const TARGET_DATABASE = 'sistema_enterprise_qa_industrial_disposable';
const TARGET_MARKER = 'traceflow-qa-industrial-disposable-v1';
const TEST_ONLY = 'TEST_ONLY';
const ORDER_QUANTITY_KG = 500;
const PARTIAL_QUANTITY_KG = 250;

class Run11Error extends Error {
  constructor(code, message) { super(message); this.name = 'Run11Error'; this.code = code; }
}

function fail(code, message) { throw new Run11Error(code, message); }

function uuid(value, label) {
  const text = String(value || '').trim().toUpperCase();
  if (!/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/.test(text)) {
    fail('RUN11_UUID_INVALID', `${label} must be a UUID.`);
  }
  return text;
}

function fixtureNamespace(executionKey) {
  const key = uuid(executionKey, 'executionKey');
  return `TEST_ONLY:TF-RUN-11-${key}`;
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function assertTargetIdentity(target, expectedInstanceId) {
  if (!target || target.verified !== true || target.database !== TARGET_DATABASE || target.host !== '127.0.0.1' ||
      Number(target.port) !== 5432 || target.marker !== TARGET_MARKER || target.instanceId !== expectedInstanceId) {
    fail('RUN11_TARGET_MISMATCH', 'RUN11 requires the exact verified disposable industrial QA identity.');
  }
  return true;
}

// The sealed v2 material marks its name TEST_ONLY and its description with
// the catalog namespace. Compare the exact sealed values; the description
// itself does not contain the literal TEST_ONLY marker.
function matchesSealedTestOnlyMaterial(material, sealedMaterial, catalogNamespace) {
  const namespace = String(catalogNamespace || '').trim();
  return Boolean(namespace && sealedMaterial?.is_active === true &&
    String(sealedMaterial.name || '').includes(TEST_ONLY) &&
    String(sealedMaterial.description || '').includes(namespace) &&
    String(sealedMaterial.internal_code || '').startsWith('MP-') &&
    material?.internal_code === sealedMaterial.internal_code &&
    material?.name === sealedMaterial.name && material?.description === sealedMaterial.description);
}

function resolveRun11KgUnit(material, units) {
  const id = Number(material?.base_unit_id ?? material?.base_unit?.id);
  const matches = (Array.isArray(units) ? units : []).filter((unit) => Number(unit.id) === id);
  if (!Number.isSafeInteger(id) || id < 1 || matches.length !== 1 || matches[0].is_active === false ||
      String(matches[0].code || '').toUpperCase() !== 'KG' ||
      (material?.base_unit?.id != null && Number(material.base_unit.id) !== id) ||
      String(material?.base_unit?.code || material?.base_unit_code || '').toUpperCase() !== 'KG') {
    fail('RUN11_KG_UNIT_MISMATCH', 'The sealed material must reference exactly one active KG unit in the live catalog.');
  }
  return matches[0];
}

function assertRun11FixtureBindings({ extension, extensionFileSha256, expectedInstanceId, material, qrBatch, lots, order, allowPreparing = false, allowPartial = false } = {}) {
  const namespace = String(order?.notes || '').match(/TEST_ONLY:TF-RUN-11-[A-F0-9-]{36}/i)?.[0] || '';
  const fixtureCatalog = extension?.extensionEvidence?.fixtureCatalog;
  const extensionNamespace = String(fixtureCatalog?.namespace || extension?.extensionEvidence?.namespace || '');
  const sealedMaterials = fixtureCatalog?.records?.materials;
  const sealedFamilyId = Number(extension?.extensionEvidence?.catalogScope?.references?.familyId);
  const sealedMaterialMatches = Array.isArray(sealedMaterials)
    ? sealedMaterials.filter((row) => String(row?.internal_code || '').toUpperCase() === String(material?.internal_code || '').toUpperCase())
    : [];
  if (!extension || extension.status !== 'SEALED' || extension.target?.database !== TARGET_DATABASE ||
      extension.target?.marker !== TARGET_MARKER || extension.target?.instanceId !== expectedInstanceId ||
      !/^[a-f0-9]{64}$/i.test(String(extensionFileSha256 || '')) || !namespace ||
      material?.is_active !== true || !/^MP-/i.test(String(material?.internal_code || '')) ||
      sealedMaterialMatches.length !== 1 || !Number.isSafeInteger(sealedFamilyId) || sealedFamilyId < 1 ||
      Number(material?.family_id ?? material?.family?.id) !== sealedFamilyId ||
      !(Number(material?.family_id ?? material?.family?.id) === 43 || /^MP-/i.test(String(material?.internal_code || ''))) ||
      String(material?.base_unit?.code || material?.base_unit_code || '').toUpperCase() !== 'KG' ||
      !matchesSealedTestOnlyMaterial(material, sealedMaterialMatches[0], extensionNamespace) ||
      Number(qrBatch?.id) < 1 || String(qrBatch?.assigned_area?.code || '').toUpperCase() !== 'ALMACEN' ||
      !String(qrBatch?.notes || '').includes(namespace) || !String(qrBatch.notes).includes(TEST_ONLY) ||
      !Array.isArray(lots) || lots.length !== 2 || !order?.uuid ||
      !(String(order.status || '').toUpperCase() === 'PENDIENTE' ||
        (allowPreparing && String(order.status || '').toUpperCase() === 'PREPARANDO' && Number(order.resolved_by) > 0))) {
    fail('RUN11_FIXTURE_BINDING_INVALID', 'RUN11 requires a sealed v2 TEST_ONLY target, one exact MP- KG material, two namespaced warehouse lots and a pending 500 KG ODC.');
  }
  const orderedItems = [...(order.items || [])].sort((a, b) => Number(a.id) - Number(b.id));
  const partial = allowPartial && order.status === 'PREPARANDO' && Number(order.resolved_by) > 0 && orderedItems.length === 2 &&
    Number(orderedItems[0].fulfilled_quantity) === PARTIAL_QUANTITY_KG && Number(orderedItems[1].fulfilled_quantity || 0) === 0;
  const consumedLotId = partial ? Number(orderedItems[0].lote_id) : null;
  const qrSet = new Set();
  for (const lot of lots) {
    const qr = String(lot?.qr_code?.qr_code || lot?.qr_code || '').trim();
    const consumed = partial && Number(lot.id) === consumedLotId;
    if (!qr || !String(lot.folio || '').includes(namespace) ||
        Number(lot.material_id) !== Number(material.id) || Number(lot.available_amount) !== (consumed ? 0 : PARTIAL_QUANTITY_KG) ||
        ![0, PARTIAL_QUANTITY_KG].includes(Number(lot.presentation_quantity || 0)) ||
        (Number(lot.presentation_quantity || 0) > 0 && String(lot.presentation_unit || '').toUpperCase() !== 'KG') ||
        lot.is_active !== !consumed || qrSet.has(qr.toUpperCase())) {
      fail('RUN11_LOT_BINDING_INVALID', 'Each RUN11 lot must be a distinct 250 KG TEST_ONLY receipt with no package or one complete 250 KG package.');
    }
    qrSet.add(qr.toUpperCase());
  }
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length !== 2 || items.some((item) => Number(item.material_id) !== Number(material.id) ||
      Number(item.requested_quantity) !== PARTIAL_QUANTITY_KG ||
      Number(item.fulfilled_quantity || 0) !== (partial && Number(item.id) === Number(orderedItems[0].id) ? PARTIAL_QUANTITY_KG : 0)) ||
      items.reduce((sum, item) => sum + Number(item.requested_quantity), 0) !== ORDER_QUANTITY_KG ||
      new Set(items.map((item) => Number(item.lote_id))).size !== 2 ||
      items.some((item) => !lots.some((lot) => Number(lot.id) === Number(item.lote_id)))) {
    fail('RUN11_ODC_FIFO_PLAN_INVALID', 'The pending 500 KG ODC must allocate two exact 250 KG FIFO lines to the two namespaced lots.');
  }
  return Object.freeze({ namespace, orderId: Number(order.id), orderUuid: String(order.uuid), materialId: Number(material.id),
    lotLines: Object.freeze(items.map((item) => Object.freeze({
      orderItemId: Number(item.id), lotId: Number(item.lote_id), qrCode: String(lots.find((lot) => Number(lot.id) === Number(item.lote_id)).qr_code?.qr_code || lots.find((lot) => Number(lot.id) === Number(item.lote_id)).qr_code),
      quantityKg: PARTIAL_QUANTITY_KG,
    })).sort((a, b) => a.orderItemId - b.orderItemId)),
    totalRequestedKg: ORDER_QUANTITY_KG, extensionFileSha256: String(extensionFileSha256).toLowerCase() });
}

function validateMovementSet(movements, binding, expectedCount) {
  const rows = Array.isArray(movements) ? movements : [];
  const scoped = rows.filter((row) => Number(row.consumption_order_id) === Number(binding.orderId) ||
    Number(row.consumption_order_item_id) === Number(binding.lotLines?.[0]?.orderItemId) ||
    Number(row.consumption_order_item_id) === Number(binding.lotLines?.[1]?.orderItemId));
  if (scoped.length !== expectedCount || scoped.some((row) => row.type !== 'CONSUMPTION' || Number(row.quantity_change) !== -PARTIAL_QUANTITY_KG)) {
    fail('RUN11_MOVEMENT_READBACK_UNAVAILABLE', `RUN11 requires readback of exactly ${expectedCount} persisted 250 KG consumption movements.`);
  }
  return scoped;
}

function assertRun11FirstPartial({ binding, order, lots, inventory, movements, traceability } = {}) {
  const lines = Array.isArray(order?.items) ? order.items : [];
  const first = binding?.lotLines?.[0];
  const second = binding?.lotLines?.[1];
  const byLot = new Map((lots || []).map((lot) => [Number(lot.id), lot]));
  const firstLine = lines.find((item) => Number(item.id) === Number(first?.orderItemId));
  const secondLine = lines.find((item) => Number(item.id) === Number(second?.orderItemId));
  const movementsAfterFirst = validateMovementSet(movements, binding, 1);
  const checks = {
    status: String(order?.status || '').toUpperCase() === 'PREPARANDO',
    firstLine: Number(firstLine?.fulfilled_quantity) === PARTIAL_QUANTITY_KG,
    secondLine: Number(secondLine?.fulfilled_quantity || 0) === 0,
    firstLot: Number(byLot.get(first?.lotId)?.available_amount) === 0 && byLot.get(first?.lotId)?.is_active !== true,
    secondLot: Number(byLot.get(second?.lotId)?.available_amount) === PARTIAL_QUANTITY_KG,
    inventory: Number(inventory?.available_quantity ?? inventory?.amount) === PARTIAL_QUANTITY_KG,
    child: !!firstLine?.child_qr?.qr_code && firstLine.child_qr.qr_code !== secondLine?.child_qr?.qr_code,
    parentTrace: String(traceability || '').includes(first?.qrCode),
    childTrace: !!firstLine?.child_qr?.qr_code && String(traceability || '').includes(firstLine.child_qr.qr_code),
    movement: Number(movementsAfterFirst[0].consumption_order_item_id) === first?.orderItemId,
  };
  const failures = Object.keys(checks).filter((key) => !checks[key]);
  if (failures.length) fail('RUN11_PARTIAL_STATE_MISMATCH', `Operation one readback differs at ${failures.join(', ')}.`);
  return Object.freeze({ orderPendingKg: PARTIAL_QUANTITY_KG, inventoryKg: PARTIAL_QUANTITY_KG,
    consumedLotId: first.lotId, remainingLotId: second.lotId, childQr: firstLine.child_qr.qr_code,
    movementIds: Object.freeze(movementsAfterFirst.map((row) => Number(row.id))) });
}

function assertRun11CompleteWithoutDoubleDebit({ binding, firstState, order, lots, inventory, movements, traceability } = {}) {
  const lines = Array.isArray(order?.items) ? order.items : [];
  const byLot = new Map((lots || []).map((lot) => [Number(lot.id), lot]));
  const children = lines.map((item) => String(item?.child_qr?.qr_code || '')).filter(Boolean);
  const movementRows = validateMovementSet(movements, binding, 2);
  const firstLotBalance = Number(byLot.get(binding.lotLines[0].lotId)?.available_amount);
  const secondLotBalance = Number(byLot.get(binding.lotLines[1].lotId)?.available_amount);
  if (String(order?.status || '').toUpperCase() !== 'SURTIDA' ||
      lines.reduce((sum, item) => sum + Number(item.fulfilled_quantity || 0), 0) !== ORDER_QUANTITY_KG ||
      Number(inventory?.available_quantity ?? inventory?.amount) !== 0 || firstLotBalance !== 0 || secondLotBalance !== 0 ||
      children.length !== 2 || new Set(children).size !== 2 ||
      movementRows.some((row) => Number(row.consumption_order_item_id) === Number(binding.lotLines[0].orderItemId) && Number(row.quantity_change) !== -PARTIAL_QUANTITY_KG) ||
      !firstState?.childQr || children.filter((qr) => qr === firstState.childQr).length !== 1 ||
      !String(traceability || '').includes(firstState.childQr) ||
      !movementRows.some((row) => Number(row.consumption_order_item_id) === Number(binding.lotLines[0].orderItemId)) ||
      !movementRows.some((row) => Number(row.consumption_order_item_id) === Number(binding.lotLines[1].orderItemId))) {
    fail('RUN11_DOUBLE_DEBIT_OR_READBACK_MISMATCH', 'The second 250 KG operation must consume only the remaining line; the first lot, movement and child WIP must not be debited again.');
  }
  return Object.freeze({ orderFulfilledKg: ORDER_QUANTITY_KG, inventoryKg: 0,
    distinctChildQrCount: children.length, movementIds: Object.freeze(movementRows.map((row) => Number(row.id)).sort((a, b) => a - b)),
    firstMovementPreserved: true, duplicateDebitCount: 0 });
}

function assertRun11FollowupOperationConsumesRemainder({ binding, firstState, firstOrder, followupOrder,
  followupItemId, lots, inventory, movements, traceability } = {}) {
  const firstLines = Array.isArray(firstOrder?.items) ? firstOrder.items : [];
  const secondLines = Array.isArray(followupOrder?.items) ? followupOrder.items : [];
  const byLot = new Map((lots || []).map((lot) => [Number(lot.id), lot]));
  const firstLotLine = firstLines.find((item) => Number(item.id) === Number(binding?.lotLines?.[0]?.orderItemId));
  const pendingFirstLotLine = firstLines.find((item) => Number(item.id) === Number(binding?.lotLines?.[1]?.orderItemId));
  const secondItem = secondLines.find((item) => Number(item.id) === Number(followupItemId));
  const rows = Array.isArray(movements) ? movements : [];
  const firstMovement = rows.filter((row) => Number(row.consumption_order_id) === Number(binding?.orderId));
  const secondMovement = rows.filter((row) => Number(row.consumption_order_id) === Number(followupOrder?.id));
  const movementIds = rows.map((row) => Number(row.id));
  const firstChild = String(firstLotLine?.child_qr?.qr_code || '');
  const followupChild = String(secondItem?.child_qr?.qr_code || '');
  if (String(firstOrder?.status || '').toUpperCase() !== 'PREPARANDO' ||
      Number(firstLotLine?.fulfilled_quantity) !== PARTIAL_QUANTITY_KG ||
      Number(pendingFirstLotLine?.fulfilled_quantity || 0) !== 0 ||
      String(followupOrder?.status || '').toUpperCase() !== 'SURTIDA' ||
      secondLines.length !== 1 || Number(secondItem?.fulfilled_quantity) !== PARTIAL_QUANTITY_KG ||
      Number(secondItem?.requested_quantity) !== PARTIAL_QUANTITY_KG ||
      Number(inventory?.available_quantity ?? inventory?.amount) !== 0 ||
      Number(byLot.get(binding.lotLines[0].lotId)?.available_amount) !== 0 ||
      Number(byLot.get(binding.lotLines[1].lotId)?.available_amount) !== 0 ||
      firstMovement.length !== 1 || Number(firstMovement[0].consumption_order_item_id) !== Number(binding.lotLines[0].orderItemId) ||
      firstMovement[0].type !== 'CONSUMPTION' || Number(firstMovement[0].quantity_change) !== -PARTIAL_QUANTITY_KG ||
      secondMovement.length !== 1 || Number(secondMovement[0].consumption_order_item_id) !== Number(followupItemId) ||
      secondMovement[0].type !== 'CONSUMPTION' || Number(secondMovement[0].quantity_change) !== -PARTIAL_QUANTITY_KG ||
      movementIds.length !== 2 || new Set(movementIds).size !== 2 || !firstState?.childQr || firstChild !== firstState.childQr ||
      !followupChild || followupChild === firstChild || !String(traceability || '').includes(firstState.childQr) ||
      !String(traceability || '').includes(followupChild) || !firstState?.movementIds?.includes(Number(firstMovement[0]?.id))) {
    fail('RUN11_FOLLOWUP_OPERATION_MISMATCH', 'The 500 KG ODC must remain partial at 250 KG; a separate compatible ODC must consume the remaining 250 KG with a second unique movement and preserve the first child/movement.');
  }
  return Object.freeze({ firstOrderPendingKg: PARTIAL_QUANTITY_KG, followupOrderFulfilledKg: PARTIAL_QUANTITY_KG,
    inventoryKg: 0, movementIds: Object.freeze(movementIds.sort((a, b) => a - b)),
    firstMovementPreserved: true, duplicateDebitCount: 0, distinctChildQrCount: 2 });
}

function createVisibleScanAction({ qrCode, qrReadback, qrBatch, namespace } = {}) {
  const qr = String(qrCode || '').trim();
  if (!qr || !String(namespace || '').startsWith('TEST_ONLY:TF-RUN-11-') ||
      Number(qrReadback?.batch_id) !== Number(qrBatch?.id) ||
      String(qrReadback?.qr_code || '').toUpperCase() !== qr.toUpperCase() ||
      !['GENERATED', 'UNASSIGNED', 'ASSIGNED', 'ACTIVE'].includes(String(qrReadback?.status || '').toUpperCase()) ||
      qrReadback?.is_active === false || String(qrReadback?.assigned_area?.code || '').toUpperCase() !== 'ALMACEN' ||
      String(qrBatch?.notes || '').includes(namespace) === false || String(qrBatch?.notes || '').includes(TEST_ONLY) === false) {
    fail('RUN11_SCAN_QR_INVALID', 'A uniquely read-back ALMACEN QR from this namespaced TEST_ONLY batch is required.');
  }
  return async (ui) => {
    await ui.getByRole('button', { name: 'Escanear Lotes' }).click();
    await ui.getByRole('button', { name: /Escribir código|Entrada Manual/ }).last().click();
    await ui.getByPlaceholder('Escribe o pistolea el código QR...').fill(qr);
    await ui.getByRole('button', { name: 'Ingresar', exact: true }).click();
  };
}

function createRun11OrderSearchAction(orderNumber) {
  const value = String(orderNumber || '').trim();
  if (!value) fail('RUN11_ORDER_NUMBER_INVALID', 'A read-back consumption order number is required.');
  return async (page) => {
    await page.goto(`${UI_ORIGIN}/warehouse/orders?area_id=4&area_name=Extrusion`, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Buscar por folio, solicitante, área o estado...').fill(value);
    const row = page.getByText(value, { exact: true }).locator('..').locator('..');
    await row.getByRole('button', { name: 'Ver Detalles de la Orden' }).click();
  };
}

function assertRun11ArtifactTarget(document, expectedInstanceId, expectedExtensionSha256) {
  if (document?.format !== FORMAT || document?.formatVersion !== FORMAT_VERSION || document?.testOnly !== true ||
      document?.status !== 'READBACK_VERIFIED' || document?.target?.database !== TARGET_DATABASE ||
      document?.target?.marker !== TARGET_MARKER || document?.target?.instanceId !== expectedInstanceId ||
      document?.extensionFileSha256 !== expectedExtensionSha256 ||
      fingerprint({ ...document, payloadSha256: undefined }) !== document?.payloadSha256) {
    fail('RUN11_ARTIFACT_SEAL_INVALID', 'RUN11 evidence must bind the exact v2 extension, target instance and intact payload seal.');
  }
  return true;
}

module.exports = {
  FORMAT, FORMAT_VERSION, API_ORIGIN, UI_ORIGIN, TARGET_DATABASE, TARGET_MARKER, TEST_ONLY,
  ORDER_QUANTITY_KG, PARTIAL_QUANTITY_KG, Run11Error, fixtureNamespace, assertTargetIdentity,
  matchesSealedTestOnlyMaterial, resolveRun11KgUnit,
  assertRun11FixtureBindings, assertRun11FirstPartial, assertRun11CompleteWithoutDoubleDebit,
  assertRun11FollowupOperationConsumesRemainder,
  createVisibleScanAction, createRun11OrderSearchAction, assertRun11ArtifactTarget,
};
