'use strict';

function assertMaterialReceivable(material) {
  const status = String(material?.status ?? '').trim().toUpperCase();
  if (!material || material.is_active === false || (status ? status !== 'ACTIVE' : material.is_active !== true)) {
    throw Object.assign(
      new Error('El material está inactivo o no está habilitado para recepción.'),
      { statusCode: 409, code: 'MATERIAL_NOT_RECEIVABLE' },
    );
  }
}

function assertReceptionUnitMatchesMaterial(material, unitId) {
  const expectedUnitId = Number(material?.base_unit_id);
  const receivedUnitId = Number(unitId);
  if (!Number.isSafeInteger(expectedUnitId) || expectedUnitId <= 0 ||
      !Number.isSafeInteger(receivedUnitId) || receivedUnitId <= 0 || receivedUnitId !== expectedUnitId) {
    throw Object.assign(
      new Error('La unidad de recepción debe coincidir con la unidad base del material.'),
      { statusCode: 409, code: 'RECEPTION_UNIT_MISMATCH' },
    );
  }
}

module.exports = { assertMaterialReceivable, assertReceptionUnitMatchesMaterial };
