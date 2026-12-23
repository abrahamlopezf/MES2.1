'use strict';
const { expect }=require('@playwright/test');
const { apiGet, records, performUiWrite }=require('./run06-visible-preparation-helpers.v1.cjs');
const { previewIndustrialQr }=require('./run17-qr-preview.v1.cjs');
const { receiptFolio }=require('./industrial-receipt-folio.v1.cjs');
const UI='http://127.0.0.1:5174';
function normalized(v){return String(v||'').trim().toUpperCase();}
function roundKg(v){return Number(Number(v).toFixed(3));}
function fail(code,message){throw Object.assign(new Error(message),{code});}
function findExact(rows,predicate,code,message){const matches=rows.filter(predicate);if(matches.length!==1)fail(code,message);return matches[0];}
async function receiveMaterialThroughUi(adminPage, { namespace, material, unit, location, qrCode, batch, token, quantity, receiptIndex, journal, stockPage, runId = 'RUN-17' } = {}) {
  const folio = receiptFolio(namespace, runId, receiptIndex);
  if (normalized(token?.code) !== normalized(qrCode)) fail('RECEIPT_QR_BINDING_INVALID', 'The exact issued QR token is required.');
  const scanPayload = await previewIndustrialQr({ page: adminPage, runId, namespace, batch, token });
  await adminPage.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(scanPayload)}`, { waitUntil: 'domcontentloaded' });
  await expect(adminPage.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await adminPage.getByText('Buscar por código o nombre...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  // SearchSelect renders an optional category prefix followed by code and name.
  const categoryPrefix = material.category?.code ? `${material.category.code} ` : '';
  const materialCode = material.internal_code || material.material_code?.code || '';
  const materialOption = adminPage.getByText(`${categoryPrefix}${materialCode} - ${material.name}`, { exact: true });
  await expect(materialOption).toHaveCount(1);
  await materialOption.click();
  await adminPage.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await adminPage.getByText('Seleccionar localidad...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await adminPage.getByText(`${location.code} - ${location.name}`, { exact: true }).click();
  await adminPage.getByPlaceholder('Ej. 1000').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 25').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 12.50').fill('0');
  await adminPage.getByPlaceholder('Ej. Empaque dañado').fill(`${namespace}; TEST_ONLY ${runId} synthetic material receipt ${receiptIndex}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RECEIPT', materialId: Number(material.id), qrCode, quantity, folio });
  const result = await performUiWrite(adminPage, {
    pathname: '/api/reception', label: `RUN-17 receipt ${receiptIndex}`,
    validatePayload: (payload) => {
      if (normalized(payload?.qr_code_value) !== normalized(qrCode) || Number(payload?.material_id) !== Number(material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(unit.id) ||
          Number(payload?.quantity) !== Number(quantity) || Number(payload?.presentation_quantity) !== Number(quantity) ||
          normalized(payload?.presentation_unit) !== 'KG' || Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== folio || !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN17_RECEIPT_REQUEST_MISMATCH', 'Visible receipt differs from the exact namespaced material, live KG base unit, zero-cost, and TEST_ONLY quantity contract.');
      }
    },
    action: () => adminPage.getByRole('button', { name: 'Guardar Material', exact: true }).click(),
  });
  await expect(adminPage.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const lotRows = records(await apiGet(stockPage, `/api/warehouse/inventory/${material.id}/lotes`));
  const lot = findExact(lotRows, (row) => String(row.folio || '') === folio &&
    normalized(row.qr_code?.qr_code || row.qr_code?.industrialCode) === normalized(qrCode),
  'RUN17_RECEIPT_LOT_READBACK_MISSING', `Persisted application readback did not find the exact RUN-17 receipt lot ${receiptIndex}.`);
  if (roundKg(lot.available_amount) !== roundKg(quantity) || Number(lot.material_id) !== Number(material.id) || lot.is_active !== true ||
      Number(material.base_unit_id || material.base_unit?.id) !== Number(unit.id) ||
      normalized(lot.presentation_unit) !== 'KG' || Number(lot.presentation_quantity) !== Number(quantity)) {
    fail('RUN17_RECEIPT_LOT_READBACK_MISMATCH', `RUN-17 receipt lot ${receiptIndex} differs from its exact TEST_ONLY material, unit, QR or quantity.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RECEIPT', materialId: Number(material.id),
    lotId: Number(lot.id), qrCode, quantity: roundKg(lot.available_amount), unitId: Number(unit.id), folio });
  return Object.freeze({ lot, qrCode, quantity: roundKg(quantity), materialId: Number(material.id), unitId: Number(unit.id) });
}


module.exports={receiveMaterialThroughUi};
