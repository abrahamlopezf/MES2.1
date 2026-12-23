'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertMaterialReceivable, assertReceptionUnitMatchesMaterial } = require('./receiveMaterial.rules');

test('permite recibir un material activo', () => {
  assert.doesNotThrow(() => assertMaterialReceivable({ id: 4, status: 'ACTIVE', is_active: true }));
});

test('validates reception unit against the selected material base unit', () => {
  assert.doesNotThrow(() => assertReceptionUnitMatchesMaterial({ base_unit_id: 2 }, 2));
  assert.throws(
    () => assertReceptionUnitMatchesMaterial({ base_unit_id: 2 }, 1),
    (error) => error.code === 'RECEPTION_UNIT_MISMATCH' && error.statusCode === 409,
  );
  assert.throws(
    () => assertReceptionUnitMatchesMaterial({ base_unit_id: null }, 2),
    (error) => error.code === 'RECEPTION_UNIT_MISMATCH' && error.statusCode === 409,
  );
});

test('rechaza un material inactivo aunque su status diga ACTIVE', () => {
  assert.throws(
    () => assertMaterialReceivable({ id: 4, status: 'ACTIVE', is_active: false }),
    (error) => error.statusCode === 409 && error.code === 'MATERIAL_NOT_RECEIVABLE',
  );
});

test('rechaza estados de catálogo que no están habilitados para recepción', () => {
  for (const status of ['DRAFT', 'BLOCKED', 'DISCONTINUED', 'OBSOLETE', 'UNKNOWN']) {
    assert.throws(
      () => assertMaterialReceivable({ id: 4, status, is_active: true }),
      (error) => error.statusCode === 409 && error.code === 'MATERIAL_NOT_RECEIVABLE',
      status,
    );
  }
});

test('permite filas históricas sin status solo cuando no están marcadas inactivas', () => {
  assert.doesNotThrow(() => assertMaterialReceivable({ id: 4, is_active: true }));
  assert.throws(
    () => assertMaterialReceivable({ id: 4 }),
    (error) => error.code === 'MATERIAL_NOT_RECEIVABLE',
  );
});
