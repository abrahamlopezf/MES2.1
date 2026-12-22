'use strict';

async function findCatalogMasterSpecifications(Model, options = {}) {
  const { where = {}, activeOnly = false, ...queryOptions } = options;
  return Model.findAll({
    ...queryOptions,
    where: {
      ...where,
      ...(activeOnly ? { is_active: true } : {}),
      is_catalog_master: true,
    },
  });
}

async function findCatalogMasterSpecificationById(Model, id, options = {}) {
  const { where = {}, activeOnly = false, ...queryOptions } = options;
  return Model.findOne({
    ...queryOptions,
    where: {
      ...where,
      id,
      ...(activeOnly ? { is_active: true } : {}),
      is_catalog_master: true,
    },
  });
}

module.exports = {
  findCatalogMasterSpecifications,
  findCatalogMasterSpecificationById,
};
