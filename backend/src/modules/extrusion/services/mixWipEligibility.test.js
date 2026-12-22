'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEligibleWipMaterialIds } = require('./mixWipEligibility');

test('PP WIP accepts active materials consolidated under the same name', () => {
  const eligible = getEligibleWipMaterialIds({
    ingredient: { material_id: 27, material: { name: 'POLIPROPILENO (B)', internal_code: 'MP-POL-008' } },
    equivalentMaterialIds: [27, 28, 29],
  });

  assert.deepEqual([...eligible], [27, 28, 29]);
});

test('non-PP WIP preserves active material equivalences and the exact recipe material', () => {
  const eligible = getEligibleWipMaterialIds({
    ingredient: { material_id: 45, material: { name: 'CONCENTRADO UVPP20', internal_code: 'MP-CON-009' } },
    equivalentMaterialIds: [45, 46],
  });

  assert.deepEqual([...eligible], [45, 46]);
});

test('invalid formula material IDs never authorize WIP materials', () => {
  assert.equal(getEligibleWipMaterialIds({ ingredient: { material_id: 0 }, equivalentMaterialIds: [5] }).size, 0);
});
