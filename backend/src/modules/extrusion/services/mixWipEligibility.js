'use strict';

const getEligibleWipMaterialIds = ({ ingredient, equivalentMaterialIds = [] }) => {
  const materialId = Number(ingredient?.material_id);
  if (!Number.isInteger(materialId) || materialId <= 0) return new Set();
  return new Set([...equivalentMaterialIds.map(Number), materialId].filter((id) => Number.isInteger(id) && id > 0));
};

module.exports = { getEligibleWipMaterialIds };
