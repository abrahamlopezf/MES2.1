'use strict';

function check(condition, code) {
  if (!condition) throw Object.assign(new Error(`RUN-09 blocked: ${code}.`), { code });
}
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;

function readRows(payload) {
  let value = payload;
  for (let i = 0; i < 4 && value && !Array.isArray(value) && value.data !== undefined; i++) value = value.data;
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'lotes']) if (Array.isArray(value?.[key])) return value[key];
  check(false, 'RUN09_READBACK_SHAPE_INVALID');
}

function assertEmptyStock(materialId, lots, inventory) {
  check(positive(materialId) && Array.isArray(lots) && Array.isArray(inventory), 'RUN09_STOCK_READBACK_INVALID');
  for (const lot of lots) {
    check(Number(lot.material_id || lot.material?.id) === Number(materialId) && typeof lot.is_active === 'boolean', 'RUN09_LOT_IDENTITY_INVALID');
    if (lot.is_active) check(lot.available_amount != null && Number.isFinite(Number(lot.available_amount)) &&
      Number(lot.available_amount) === 0, 'RUN09_STOCK_NOT_EMPTY');
  }
  check(inventory.length <= 1, 'RUN09_INVENTORY_AMBIGUOUS');
  for (const row of inventory) {
    const amount = row.available_quantity ?? row.amount;
    check(Number(row.material_id || row.material?.id) === Number(materialId) && amount != null &&
      Number.isFinite(Number(amount)) && Number(amount) === 0, 'RUN09_STOCK_NOT_EMPTY');
    if (row.equivalent_available_amount != null) check(Number.isFinite(Number(row.equivalent_available_amount)) &&
      Number(row.equivalent_available_amount) === 0, 'RUN09_EQUIVALENT_STOCK_NOT_EMPTY');
  }
}

function assertNoForeignEligibleRacks(racks, sessionId, ptiId) {
  check(Array.isArray(racks) && positive(sessionId) && positive(ptiId), 'RUN09_RACK_READBACK_INVALID');
  for (const rack of racks) {
    check(positive(rack.id) && rack.current_quantity != null && Number.isFinite(Number(rack.current_quantity)) &&
      Number(rack.current_quantity) >= 0 && Number(rack.max_capacity) > 0, 'RUN09_RACK_READBACK_INVALID');
    const custody = rack.custody_shift_session_id;
    const available = custody == null || Number(custody) === Number(sessionId);
    const quantity = Number(rack.current_quantity);
    check(!(available && quantity < Number(rack.max_capacity) &&
      (quantity === 0 || Number(rack.current_pti_product_id) === Number(ptiId))), 'RUN09_FOREIGN_RACK_ELIGIBLE');
  }
}

async function selectActiveMix(page, binding) {
  check(new URL(page.url()).origin === 'http://127.0.0.1:5174' && positive(binding.extruderId) &&
    typeof binding.mixtureQr === 'string' && binding.mixtureQr.length > 0, 'RUN09_UI_SCOPE_INVALID');
  const list = page.locator('#active-extrusion-queues');
  const toggle = page.locator('button[aria-controls="active-extrusion-queues"]');
  await toggle.waitFor({ state: 'visible' });
  const selected = await toggle.innerText();
  if (!selected.includes(`Extrusora ${Number(binding.extruderId)} · mezcla activa`)) {
    if (!(await list.isVisible())) await toggle.click();
    const card = list.getByRole('button').filter({ has: page.getByText(binding.mixtureQr, { exact: true }) });
    check(await card.count() === 1, 'RUN09_MIX_CARD_INVALID');
    await card.click();
  }
  await page.getByText(binding.ptiCode, { exact: false }).waitFor({ state: 'visible' });
  check((await toggle.innerText()).includes(`Extrusora ${Number(binding.extruderId)} · mezcla activa`), 'RUN09_MIX_NOT_SELECTED');
}

async function openSecondaryOptions(page) {
  const field = page.getByPlaceholder('0.00', { exact: true });
  if (!(await field.isVisible())) await page.getByRole('button', { name: /Opciones Adicionales de Turno/ }).click();
  await field.waitFor({ state: 'visible' });
  return { scrapWeight: field, reason: page.locator('label').filter({ hasText: /^Motivo de Merma$/ }).locator('xpath=..').locator('select') };
}

module.exports = { readRows, assertEmptyStock, assertNoForeignEligibleRacks, selectActiveMix, openSecondaryOptions };
