'use strict';

// Receipt requests carry unit_id, while lotes persist presentation fields and
// reference the material whose base unit was validated by the receipt service.
function matchesReceiptLot({ lot, material, unit, quantity }) {
  const kg = value => String(value || '').trim().toUpperCase() === 'KG';
  const sameAmount = (a, b) => Number.isFinite(Number(a)) && Number(a) > 0 && Math.abs(Number(a) - Number(b)) < 0.0005;
  return Boolean(lot && material && unit && Number(material.base_unit_id || material.base_unit?.id) === Number(unit.id) &&
    Number(unit.id) > 0 && kg(unit.code) && unit.is_active === true && Number(lot.material_id) === Number(material.id) &&
    lot.is_active === true && sameAmount(lot.available_amount, quantity) && sameAmount(lot.presentation_quantity, quantity) && kg(lot.presentation_unit));
}
module.exports = { matchesReceiptLot };
