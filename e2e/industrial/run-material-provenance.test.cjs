'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateTestOnlyMaterialProvenance,
  selectRunTestOnlyMaterial,
  matchRunTestOnlyMaterialApiRecord,
} = require('./run-material-provenance.cjs');

const provenance = Array.from({ length: 6 }, (_, index) => ({
  sourceInternalCode: `SOURCE-${String(index + 1).padStart(2, '0')}`,
  testOnlyInternalCode: `TF16-${String(6 - index).padStart(2, '0')}`,
  testOnlyMaterialCode: `TF16-MC-${String(index + 1).padStart(2, '0')}`,
  materialId: index + 100,
  baseUnitCode: 'KG',
}));

test('RUN-18 and RUN-19 receive stable, distinct materials independent of report array order', () => {
  const r18 = selectRunTestOnlyMaterial(provenance, 'RUN-18');
  const r19 = selectRunTestOnlyMaterial(provenance, 'RUN-19');
  const shuffledR18 = selectRunTestOnlyMaterial([...provenance].reverse(), 'RUN-18');
  const shuffledR19 = selectRunTestOnlyMaterial([...provenance].reverse(), 'RUN-19');
  assert.equal(r18.valid, true);
  assert.equal(r19.valid, true);
  assert.notEqual(r18.material.materialId, r19.material.materialId);
  assert.equal(r18.material.testOnlyInternalCode, shuffledR18.material.testOnlyInternalCode);
  assert.equal(r19.material.testOnlyInternalCode, shuffledR19.material.testOnlyInternalCode);
});

test('missing, malformed, duplicated, or non-KG provenance fails closed', () => {
  assert.equal(validateTestOnlyMaterialProvenance(null).valid, false);
  assert.equal(validateTestOnlyMaterialProvenance(provenance.slice(0, 5)).valid, false);
  assert.equal(selectRunTestOnlyMaterial(provenance, 'RUN-16').valid, false);

  const duplicateId = provenance.map((item) => ({ ...item }));
  duplicateId[5].materialId = duplicateId[0].materialId;
  assert.equal(validateTestOnlyMaterialProvenance(duplicateId).valid, false);

  const wrongUnit = provenance.map((item) => ({ ...item }));
  wrongUnit[2].baseUnitCode = 'LB';
  assert.equal(validateTestOnlyMaterialProvenance(wrongUnit).valid, false);
});

test('only one API row matching the sealed ID/code and exact active KG status is accepted', () => {
  const selected = selectRunTestOnlyMaterial(provenance, 'RUN-18').material;
  const apiRow = {
    id: selected.materialId,
    internal_code: selected.testOnlyInternalCode,
    is_active: true,
    status: 'ACTIVE',
    base_unit: { code: 'KG' },
  };
  assert.deepEqual(matchRunTestOnlyMaterialApiRecord(selected, [apiRow]), { valid: true, reason: null, material: apiRow });
  assert.equal(matchRunTestOnlyMaterialApiRecord(selected, [{ ...apiRow, is_active: false }]).valid, false);
  assert.equal(matchRunTestOnlyMaterialApiRecord(selected, [{ ...apiRow, base_unit: { code: 'kg' } }]).valid, false);
  assert.equal(matchRunTestOnlyMaterialApiRecord(selected, [{ ...apiRow, status: 'DRAFT' }]).valid, false);
  assert.equal(matchRunTestOnlyMaterialApiRecord(selected, [{ ...apiRow, id: selected.materialId + 1 }]).valid, false);
  assert.equal(matchRunTestOnlyMaterialApiRecord(selected, [apiRow, { ...apiRow }]).valid, false);
});
