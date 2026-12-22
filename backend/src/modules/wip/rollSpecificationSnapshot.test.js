'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const buildRollSpecificationSnapshot = require('./rollSpecificationSnapshot');

test('preserves the non-financial configuration, input route, and recipe used by a roll operation', () => {
  const spec = {
    id: 27,
    code: 'LINER-TEST',
    updated_at: '2026-12-11T10:00:00.000Z',
    configuration_status: 'ACTIVA',
    is_active: true,
    output_pti_code: 'PTI-LINER-TEST',
    name: 'Liner de prueba',
    process_type: 'EXPANSION',
    target_width_cm: '120.00',
    target_grammage_g_per_m: '85.00',
    output_product_name: 'Rollo de prueba',
    expected_output_quantity: '100.00',
    expected_output_unit: 'M',
    standard_output_meters: '100.00',
    standard_waste_percentage: '2.00',
    cost_transformation_index: '1.2500',
    loom_roll_requirements: { allowed_bom_ids: [4], accepted_input_stages: ['TELARES'] },
    materials: [{
      id: 8,
      material_id: 91,
      quantity: '0.250',
      unit: 'KG',
      notes: 'TEST_ONLY',
      material: { id: 91, internal_code: 'TEST-RESIN', name: 'Resina sintética', status: 'ACTIVE' },
    }],
  };
  const route = ['TELARES', 'GLOBO', 'CORTE'];

  const snapshot = buildRollSpecificationSnapshot({ toJSON: () => spec }, ' globo ', route);

  assert.equal(snapshot.area, 'GLOBO');
  assert.equal(snapshot.specification_id, 27);
  assert.equal(snapshot.attributes.output_pti_code, 'PTI-LINER-TEST');
  assert.deepEqual(snapshot.input_requirements, { allowed_bom_ids: [4], accepted_input_stages: ['TELARES'] });
  assert.deepEqual(snapshot.source_route, route);
  assert.deepEqual(snapshot.materials, [{
    recipe_line_id: 8,
    material_id: 91,
    material_code: 'TEST-RESIN',
    material_name: 'Resina sintética',
    material_status: 'ACTIVE',
    quantity: '0.250',
    unit: 'KG',
    notes: 'TEST_ONLY',
  }]);
  assert.equal(JSON.stringify(snapshot).includes('cost_transformation_index'), false);
});

test('does not share mutable route/requirement objects with the current catalog record', () => {
  const route = ['TELARES', 'LAMINADO', 'CORTE'];
  const requirements = { allowed_bom_ids: [12] };
  const snapshot = buildRollSpecificationSnapshot({ loom_roll_requirements: requirements }, 'LAMINADO', route);

  snapshot.source_route.push('VENTA');
  snapshot.input_requirements.allowed_bom_ids.push(13);

  assert.deepEqual(route, ['TELARES', 'LAMINADO', 'CORTE']);
  assert.deepEqual(requirements, { allowed_bom_ids: [12] });
});

test('rejects unknown process identities rather than manufacturing a snapshot', () => {
  assert.throws(() => buildRollSpecificationSnapshot({}, 'LINER', []), TypeError);
});