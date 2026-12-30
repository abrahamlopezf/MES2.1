'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const rollTransformation = require('./rollTransformation');

test('Liner/Globo: requirementsFor calcula fórmula oficial (88.3% PE / 10.6% Buteno / 1.1% Antibloqueo) con merma 5%', () => {
  const linerSpec = {
    code: 'LINER-STD-01',
    standard_output_meters: 1000,
    standard_waste_percentage: 5,
    materials: [
      { material_id: 101, quantity: 75, unit: 'KG', material: { name: 'POLIETILENO', internal_code: 'MP-PE-001', family_id: 43, base_unit_id: 4 } },
      { material_id: 102, quantity: 9, unit: 'KG', material: { name: 'BUTENO', internal_code: 'MP-BUT-001', family_id: 43, base_unit_id: 4 } },
      { material_id: 103, quantity: 0.9, unit: 'KG', material: { name: 'ANTIBLOQUEO', internal_code: 'MP-AB-001', family_id: 43, base_unit_id: 4 } },
    ],
  };

  const reqs = rollTransformation.requirementsFor(linerSpec, 1000);
  assert.equal(reqs.length, 3);
  assert.equal(reqs[0].required_kg, 78.75);  // 75 * 1.05
  assert.equal(reqs[1].required_kg, 9.45);   // 9 * 1.05
  assert.equal(reqs[2].required_kg, 0.945);  // 0.9 * 1.05
});

test('Laminado: requirementsFor calcula fórmula oficial (75% PP / 25% PE) y consolida equivalentes por nombre', () => {
  const lamSpec = {
    code: 'LAM-STD-01',
    standard_output_meters: 500,
    standard_waste_percentage: 5,
    materials: [
      { material_id: 201, quantity: 50, unit: 'KG', material: { name: 'Polipropileno', internal_code: 'MP-PP-001', family_id: 43, base_unit_id: 4 } },
      { material_id: 202, quantity: 25, unit: 'KG', material: { name: 'POLIPROPILENO', internal_code: 'MP-PP-002', family_id: 43, base_unit_id: 4 } },
      { material_id: 203, quantity: 25, unit: 'KG', material: { name: 'Polietileno', internal_code: 'MP-PE-001', family_id: 43, base_unit_id: 4 } },
    ],
  };

  const reqs = rollTransformation.requirementsFor(lamSpec, 1000, { consolidateEquivalentMaterials: true });
  assert.equal(reqs.length, 2);
  // 1000m / 500m = 2x -> PP = 75 * 2 * 1.05 = 157.5 kg, PE = 25 * 2 * 1.05 = 52.5 kg
  assert.deepEqual(reqs[0].material_ids, [201, 202]);
  assert.equal(reqs[0].required_kg, 157.5);
  assert.equal(reqs[1].required_kg, 52.5);
});

test('Laminado y Globo: compatibility valida BOM permitido y etapas de entrada TELARES/GLOBO', () => {
  const lamSpec = {
    loom_roll_requirements: {
      allowed_bom_ids: [10, 11],
      accepted_input_stages: ['TELARES', 'GLOBO'],
    },
  };
  assert.equal(rollTransformation.compatibility(lamSpec, { bom_id: 10, current_stage: 'TELARES' }, 'LAMINADO'), true);
  assert.equal(rollTransformation.compatibility(lamSpec, { bom_id: 11, current_stage: 'GLOBO' }, 'LAMINADO'), true);
  assert.equal(rollTransformation.compatibility(lamSpec, { bom_id: 10, current_stage: 'CORTE' }, 'LAMINADO'), false);
  assert.equal(rollTransformation.compatibility(lamSpec, { bom_id: 99, current_stage: 'TELARES' }, 'LAMINADO'), false);

  const globoSpec = { loom_roll_requirements: { allowed_bom_ids: [10] } };
  assert.equal(rollTransformation.compatibility(globoSpec, { bom_id: 10, current_stage: 'TELARES' }, 'GLOBO'), true);
  assert.equal(rollTransformation.compatibility(globoSpec, { bom_id: 12, current_stage: 'TELARES' }, 'GLOBO'), false);
});

test('validateSpecificationPayload rechaza parámetros numéricos inválidos en Laminado y Globo', () => {
  assert.throws(
    () => rollTransformation.validateSpecificationPayload({
      coating_grammage_g_per_m2: 0,
      expected_output_quantity: 1,
      standard_output_meters: 0,
    }, 'LAMINADO'),
    (err) => err.statusCode === 400 && err.code === 'INVALID_SPECIFICATION' && err.details.length >= 2,
  );

  assert.throws(
    () => rollTransformation.validateSpecificationPayload({
      target_grammage_g_per_m: -5,
      expected_output_quantity: 1,
      standard_output_meters: 1000,
    }, 'GLOBO'),
    (err) => err.statusCode === 400 && err.code === 'INVALID_SPECIFICATION' && err.details.length >= 1,
  );
});
