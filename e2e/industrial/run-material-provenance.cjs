'use strict';

const RUN_MATERIAL_SLOT = Object.freeze({ 'RUN-18': 0, 'RUN-19': 1 });

function validateTestOnlyMaterialProvenance(provenance) {
  const errors = [];
  if (!Array.isArray(provenance) || provenance.length !== 6) {
    return { valid: false, errors: ['The sealed initialization report must contain exactly six TEST_ONLY material provenance records.'], materials: [] };
  }
  const seen = {
    sourceInternalCode: new Set(),
    testOnlyInternalCode: new Set(),
    testOnlyMaterialCode: new Set(),
    materialId: new Set(),
  };
  const materials = [];
  for (const record of provenance) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      errors.push('A TEST_ONLY material provenance record is malformed.');
      continue;
    }
    const validRecord = typeof record.sourceInternalCode === 'string' && record.sourceInternalCode.trim()
      && typeof record.testOnlyInternalCode === 'string' && record.testOnlyInternalCode.trim()
      && typeof record.testOnlyMaterialCode === 'string' && record.testOnlyMaterialCode.trim()
      && Number.isSafeInteger(Number(record.materialId)) && Number(record.materialId) > 0
      && record.baseUnitCode === 'KG';
    if (!validRecord) {
      errors.push('A TEST_ONLY material provenance record lacks exact internal codes, a positive material ID, or the KG base-unit contract.');
      continue;
    }
    for (const key of Object.keys(seen)) {
      const value = key === 'materialId' ? Number(record.materialId) : record[key];
      if (seen[key].has(value)) errors.push(`TEST_ONLY material provenance contains a duplicate ${key}.`);
      seen[key].add(value);
    }
    materials.push({
      sourceInternalCode: record.sourceInternalCode,
      testOnlyInternalCode: record.testOnlyInternalCode,
      testOnlyMaterialCode: record.testOnlyMaterialCode,
      materialId: Number(record.materialId),
      baseUnitCode: record.baseUnitCode,
    });
  }
  return { valid: errors.length === 0 && materials.length === 6, errors, materials };
}

function selectRunTestOnlyMaterial(provenance, runId) {
  const validation = validateTestOnlyMaterialProvenance(provenance);
  if (!validation.valid) return { valid: false, errors: validation.errors, material: null };
  const slot = RUN_MATERIAL_SLOT[runId];
  if (!Number.isInteger(slot)) return { valid: false, errors: ['No TEST_ONLY material slot is defined for this run.'], material: null };
  const ordered = [...validation.materials].sort((left, right) =>
    left.testOnlyInternalCode < right.testOnlyInternalCode ? -1
      : left.testOnlyInternalCode > right.testOnlyInternalCode ? 1 : 0);
  if (slot >= ordered.length) return { valid: false, errors: ['The sealed TEST_ONLY material provenance does not cover this run slot.'], material: null };
  return { valid: true, errors: [], material: ordered[slot], slot };
}

function matchRunTestOnlyMaterialApiRecord(provenanceRecord, apiRows) {
  if (!provenanceRecord || !Array.isArray(apiRows)) {
    return { valid: false, reason: 'The sealed TEST_ONLY material mapping or material API rows are unavailable.', material: null };
  }
  const matches = apiRows.filter((row) => Number(row?.id) === Number(provenanceRecord.materialId)
    && String(row?.internal_code || '') === provenanceRecord.testOnlyInternalCode);
  if (matches.length !== 1) {
    return { valid: false, reason: 'The material API did not return exactly one row matching the sealed TEST_ONLY ID and internal code.', material: null };
  }
  const material = matches[0];
  const baseUnit = material.base_unit || material.baseUnit || null;
  if (material.is_active !== true || String(material.status || '').toUpperCase() !== 'ACTIVE'
    || provenanceRecord.baseUnitCode !== 'KG' || String(baseUnit?.code || '') !== 'KG') {
    return { valid: false, reason: 'The exact TEST_ONLY material API row is not active with base unit code KG.', material: null };
  }
  return { valid: true, reason: null, material };
}

module.exports = {
  RUN_MATERIAL_SLOT,
  validateTestOnlyMaterialProvenance,
  selectRunTestOnlyMaterial,
  matchRunTestOnlyMaterialApiRecord,
};
