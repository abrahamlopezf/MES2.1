'use strict';
const { expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { check, norm } = require('./run01-drain.v5.cjs');
const { previewIndustrialQr } = require('./run09-qr-preview.v2.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
const UI = 'http://127.0.0.1:5174';
async function receiveRun09(page, { namespace, material, unit, location, token, batch, quantity, index, journal, stock }) {
  check(/^TEST_ONLY:TF-RUN-09-[a-f0-9-]{36}$/i.test(namespace) && norm(token?.code).startsWith('ALM-') &&
    Number(quantity) > 0 && Number(index) >= 1 && Number(index) <= 6, 'RUN-09 receipt scope');
  const qrCode = token.code, folio = receiptFolio(namespace, 'RUN-09', index);
  const encoded = await previewIndustrialQr({ page, runId: 'RUN-09', namespace, batch, token });
  await page.goto(UI + '/warehouse/receive?qr=' + encodeURIComponent(encoded), { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await page.getByText('Buscar por código o nombre...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  const prefix = material.category?.code ? material.category.code + ' ' : '';
  const materialCode = material.internal_code || material.material_code?.code || '';
  await page.getByText(prefix + materialCode + ' - ' + material.name, { exact: true }).click();
  await page.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await page.getByText('Seleccionar localidad...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await page.getByText(location.code + ' - ' + location.name, { exact: true }).click();
  await page.getByPlaceholder('Ej. 1000').fill(String(quantity));
  await page.getByPlaceholder('Ej. 25').fill(String(quantity));
  await page.getByPlaceholder('Ej. 12.50').fill('0');
  await page.getByPlaceholder('Ej. Empaque dañado').fill(namespace + '; TEST_ONLY RUN-09 synthetic material receipt ' + index);
  journal({ event: 'RECEIPT_DISPATCH_ARMED', materialId: Number(material.id), qrCode, quantity, folio });
  await h.performUiWrite(page, { pathname: '/api/reception', label: 'RUN-09 receipt',
    validatePayload: p => check(norm(p?.qr_code_value) === norm(qrCode) && Number(p.material_id) === Number(material.id) &&
      Number(p.location_id) === Number(location.id) && Number(p.unit_id) === Number(unit.id) &&
      Number(p.quantity) === Number(quantity) && Number(p.presentation_quantity) === Number(quantity) &&
      norm(p.presentation_unit) === 'KG' && Number(p.unit_cost) === 0 && Number(p.total_cost) === 0 &&
      p.folio === folio && String(p.notes).includes(namespace) && String(p.notes).includes('TEST_ONLY'), 'receipt payload mismatch'),
    action: () => page.getByRole('button', { name: 'Guardar Material', exact: true }).click() });
  await expect(page.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const rows = h.records(await h.apiGet(stock, '/api/warehouse/inventory/' + material.id + '/lotes'));
  const matches = rows.filter(r => r.folio === folio && norm(r.qr_code?.qr_code || r.qr_code?.industrialCode) === norm(qrCode));
  check(matches.length === 1 && matches[0].is_active && Number(matches[0].material_id) === Number(material.id) &&
    Number(matches[0].available_amount) === Number(quantity) && Number(material.base_unit_id || material.base_unit?.id) === Number(unit.id) &&
    norm(matches[0].presentation_unit) === 'KG' && Number(matches[0].presentation_quantity) === Number(quantity),
    'receipt readback mismatch');
  journal({ event: 'RECEIPT_VERIFIED', materialId: Number(material.id), lotId: Number(matches[0].id), qrCode, quantity });
  return { lot: matches[0], qrCode, quantity, materialId: Number(material.id), unitId: Number(unit.id) };
}
module.exports = { receiveRun09 };
