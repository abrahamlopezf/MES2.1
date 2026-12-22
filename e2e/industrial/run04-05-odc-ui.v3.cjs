'use strict';

const { expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { assertCapturedProof } = require('./industrial-odc-notification-proof.v1.cjs');
const UI = 'http://127.0.0.1:5174';
const ORDER_REASON_PLACEHOLDER = /Especifica el motivo, máquina(?:, proceso)? o justificación del consumo/;
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(`RUN-04/05 ODC refused: ${message}`), { code: 'RUN04_05_ODC_INVALID' });
}
function verifyOrder(order, receipts, namespace, fulfilled) {
  check(order?.uuid && String(order.notes || '').includes(namespace) && Array.isArray(order.items) && order.items.length === 6 && receipts.length === 6,
    'exact namespaced six-item order required');
  if (fulfilled) check(order.status === 'SURTIDA', 'order must be fully fulfilled');
  const children = {};
  for (const receipt of receipts) {
    const matches = order.items.filter(row => Number(row.material_id) === receipt.materialId);
    const item = matches.length === 1 ? matches[0] : null;
    check(item && Number(item.lote_id) === Number(receipt.lot.id) && Number(item.requested_quantity) === receipt.quantity &&
      Number(item.fulfilled_quantity || 0) === (fulfilled ? receipt.quantity : 0), 'FIFO lot or quantity differs from the receipt');
    if (fulfilled) {
      const code = String(item.child_qr?.qr_code || '');
      check(code && Number(item.id) > 0, 'persisted child WIP QR required');
      children[receipt.materialId] = code;
    }
  }
  if (fulfilled) check(new Set(Object.values(children).map(s => s.toUpperCase())).size === 6, 'child WIP QRs must be distinct');
  return Object.freeze(children);
}
function verifyPreparedOrder(order, receipts, namespace, proof) {
  verifyOrder(order, receipts, namespace, false);
  check(order.status === 'PREPARANDO' && Number(order.id) === Number(proof?.orderId) && order.uuid === proof.uuid &&
    Array.isArray(proof.items) && proof.items.length === 6 && proof.items.every(p => {
      const rows = order.items.filter(i => Number(i.id) === Number(p.itemId));
      return rows.length === 1 && Number(rows[0].material_id) === p.materialId && Number(rows[0].lote_id) === p.lotId &&
        Number(rows[0].child_qr_id) === p.childQrId && Number(rows[0].unit_id) === p.unitId && Number(rows[0].fulfilled_quantity) === 0;
    }), 'started order no longer matches the read-only proof');
}

async function fulfillOrder({ admin, processPage, plan, receipts, areaId, journal, resume, notificationScope }) {
  check(!notificationScope || !resume, 'capture proof cannot be inferred from a resumed order');
  let uuid, route, order;
  if (resume) {
    uuid = resume.uuid;
    route = `/api/warehouse/consumption-orders/${encodeURIComponent(uuid)}`;
    order = await h.apiGet(processPage, route);
    verifyPreparedOrder(order, receipts, plan.fixtureNamespace, resume);
  } else {
  await processPage.goto(`${UI}/warehouse/orders`, { waitUntil: 'domcontentloaded' });
  await processPage.getByRole('button', { name: /^Nueva Orden/ }).click();
  await expect(processPage.getByRole('heading', { name: 'Nueva Orden de Consumo' })).toBeVisible();
  for (const receipt of receipts) {
    const code = String(receipt.lot.material?.internal_code || receipt.internalCode || '');
    check(code, 'material code required');
    await processPage.getByPlaceholder('Buscar por nombre o código...').fill(code);
    await processPage.getByText(code, { exact: true }).last().click();
    const card = processPage.getByText(code, { exact: true }).last().locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]');
    await card.locator('input[type="number"]').fill(String(receipt.quantity));
  }
  await processPage.getByPlaceholder(ORDER_REASON_PLACEHOLDER).fill(`${plan.fixtureNamespace}; TEST_ONLY ${plan.runId} mixture inputs`);
  journal({ event: 'ODC_CREATE_ARMED', runId: plan.runId, materialIds: receipts.map(r => r.materialId) });
  const created = await h.performUiWrite(processPage, { pathname: '/api/warehouse/consumption-orders', label: 'create run ODC',
    action: () => processPage.getByRole('button', { name: /^Generar Orden/ }).click(),
    validatePayload: payload => {
      check(Number(payload?.requesting_area_id) === Number(areaId) && String(payload?.notes || '').includes(plan.fixtureNamespace) &&
        payload?.items?.length === 6 && receipts.every(r => payload.items.filter(i => Number(i.material_id) === r.materialId && Number(i.quantity) === r.quantity).length === 1),
      'request must match the six exact materials, quantities and extrusion area');
    } });
  if (notificationScope) {
    const proof = assertCapturedProof(created.body?.test_only_notification, notificationScope);
    journal({ event: 'ODC_TEST_NOTIFICATION_CAPTURE_VERIFIED', namespace: proof.namespace, actorId: proof.actorId,
      recipientCount: proof.recipientCount, recipientSetSha256: proof.recipientSetSha256, delivery: proof.delivery });
  }
  uuid = created.body?.uuid;
  check(uuid, 'created order UUID missing');
  route = `/api/warehouse/consumption-orders/${encodeURIComponent(uuid)}`;
  order = await h.apiGet(processPage, route);
  verifyOrder(order, receipts, plan.fixtureNamespace, false);
  check(order.status === 'PENDIENTE', 'new order must be pending');
  await openOrder();
  journal({ event: 'ODC_START_ARMED', uuid });
  await h.performUiWrite(admin, { pathname: `${route}/status`, method: 'PUT', label: 'start run ODC',
    action: () => admin.getByRole('button', { name: 'Iniciar Preparación' }).click(),
    validatePayload: p => check(p?.status === 'PREPARANDO', 'unexpected order transition') });
  }
  async function openOrder() {
    await admin.goto(`${UI}/warehouse/orders?area_id=${encodeURIComponent(areaId)}&area_name=Extrusion`, { waitUntil: 'domcontentloaded' });
    await admin.getByPlaceholder('Buscar por folio, solicitante, área o estado...').fill(order.order_number);
    await admin.getByRole('button', { name: /Ver Detalles de la Orden|Detalles/ }).last().click();
    await expect(admin.getByRole('heading', { name: order.order_number, exact: true })).toBeVisible();
  }
  for (const receipt of receipts) {
    await openOrder();
    check(Number(receipt.lot?.id) > 0 && String(receipt.lot?.qr_code?.qr_code || receipt.lot?.qr_code?.industrialCode || '').toUpperCase() === receipt.qrCode.toUpperCase(),
      'exact persisted receipt QR required');
    journal({ event: 'ODC_SCAN_ARMED', uuid, lotId: Number(receipt.lot.id), qr: receipt.qrCode });
    await h.performUiWrite(admin, { pathname: `${route}/scan-item`, label: 'fulfill exact receipt',
      action: async () => {
        await admin.getByRole('button', { name: 'Escanear Lotes' }).click();
        await admin.getByRole('button', { name: /Escribir código|Entrada Manual/ }).last().click();
        await admin.getByPlaceholder('Escribe o pistolea el código QR...').fill(receipt.qrCode);
        await admin.getByRole('button', { name: 'Ingresar', exact: true }).click();
      }, validatePayload: p => check(String(p?.qr_code || '').toUpperCase() === receipt.qrCode.toUpperCase(), 'scan QR mismatch') });
    order = await h.apiGet(processPage, route);
  }
  const childQrs = verifyOrder(order, receipts, plan.fixtureNamespace, true);
  journal({ event: 'ODC_FULFILLED_VERIFIED', uuid, childQrs });
  return childQrs;
}

module.exports = { verifyOrder, verifyPreparedOrder, fulfillOrder, ORDER_REASON_PLACEHOLDER };
