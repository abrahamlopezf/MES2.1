'use strict';

const SNAPSHOT_FIELDS = [
  'configuration_status',
  'is_active',
  'output_pti_code',
  'name',
  'process_type',
  'lamination_type',
  'target_width_cm',
  'target_grammage_g_per_m',
  'coating_grammage_g_per_m2',
  'output_product_name',
  'expected_output_quantity',
  'expected_output_unit',
  'standard_output_meters',
  'standard_waste_percentage',
];

const cloneJson = (value) => value == null ? {} : JSON.parse(JSON.stringify(value));

function buildRollSpecificationSnapshot(specification, areaCode, sourceRoute) {
  const spec = typeof specification?.toJSON === 'function'
    ? specification.toJSON()
    : (specification || {});
  const area = String(areaCode || '').trim().toUpperCase();
  if (!['LAMINADO', 'GLOBO'].includes(area)) {
    throw new TypeError('A supported downstream process is required for a specification snapshot.');
  }

  const attributes = Object.fromEntries(
    SNAPSHOT_FIELDS
      .filter((field) => spec[field] !== undefined)
      .map((field) => [field, spec[field]]),
  );
  const materials = Array.isArray(spec.materials)
    ? spec.materials.map((line) => ({
      recipe_line_id: line.id ?? null,
      material_id: line.material_id ?? line.material?.id ?? null,
      material_code: line.material?.internal_code ?? null,
      material_name: line.material?.name ?? null,
      material_status: line.material?.status ?? null,
      quantity: line.quantity ?? null,
      unit: line.unit ?? null,
      notes: line.notes ?? null,
    }))
    : [];

  return {
    schema_version: 1,
    area,
    specification_id: spec.id ?? null,
    code: spec.code ?? null,
    updated_at: spec.updated_at ?? null,
    attributes,
    input_requirements: cloneJson(spec.loom_roll_requirements),
    source_route: Array.isArray(sourceRoute) ? cloneJson(sourceRoute) : [],
    materials,
  };
}

module.exports = buildRollSpecificationSnapshot;