'use strict';

const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('../consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../../shared/security/accessRules');
const inventoryDomainService = require('../inventoryDomain.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINANCIAL_FIELD = /cost|price|currency|financial|valuation|costo|precio|dinero|^value$|_value$/i;

const stripFinancialFields = (value, activePath = new WeakSet()) => {
  if (!value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (activePath.has(value)) return null;

  activePath.add(value);
  let source = value;
  let sourceAdded = false;
  try {
    if (!Array.isArray(value) && typeof value.toJSON === 'function') {
      source = value.toJSON();
      if (source && typeof source === 'object' && source !== value) {
        if (activePath.has(source)) return null;
        activePath.add(source);
        sourceAdded = true;
      }
    }
    if (Array.isArray(source)) return source.map((child) => stripFinancialFields(child, activePath));
    if (!source || typeof source !== 'object') return source;
    return Object.fromEntries(Object.entries(source)
      .filter(([key]) => !FINANCIAL_FIELD.test(key))
      .map(([key, child]) => [key, stripFinancialFields(child, activePath)]));
  } finally {
    if (sourceAdded) activePath.delete(source);
    activePath.delete(value);
  }
};

const hideCostsUnlessAuthorized = (value, currentUser) => (
  canViewCosts(currentUser) ? value : stripFinancialFields(value)
);

const getAreaInventoryScope = (currentUser) => {
  const isGlobalAdmin = isAdmin(currentUser);
  const areaId = getUserAreaId(currentUser);
  if (!isGlobalAdmin && !areaId) {
    throwHttpError('El usuario no tiene un área asignada para ver el inventario de área.', 403);
  }
  return isGlobalAdmin ? {} : { area_id: areaId };
};

const parseUuidList = (raw) => String(raw || '')
  .split(',')
  .map(v => v.trim())
  .filter(v => UUID_REGEX.test(v));

const parseIntList = (raw) => String(raw || '')
  .split(',')
  .map(v => parseInt(v.trim(), 10))
  .filter(v => Number.isInteger(v) && v > 0);

/**
 * Construye condiciones sobre material_id a partir de filtros de catálogo
 * (etiquetas, familias, ranking). Los valores se sanitizan antes de usarse en subqueries.
 */
const applyMaterialCatalogFilters = (where, query = {}) => {
  const conditions = [];

  if (query.tag) {
    const tags = parseUuidList(query.tag);
    conditions.push(tags.length
      ? { [Op.in]: sequelize.literal(`(SELECT mt.material_id FROM material_tags mt JOIN tags t ON mt.tag_id = t.id WHERE t.uuid IN (${tags.map(t => `'${t}'`).join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (query.family) {
    const families = parseUuidList(query.family);
    conditions.push(families.length
      ? { [Op.in]: sequelize.literal(`(SELECT m.id FROM materials m JOIN material_families f ON m.family_id = f.id WHERE f.uuid IN (${families.map(f => `'${f}'`).join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (query.ranking) {
    const rankings = parseIntList(query.ranking);
    conditions.push(rankings.length
      ? { [Op.in]: sequelize.literal(`(SELECT m.id FROM materials m WHERE m.ranking_id IN (${rankings.join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (!conditions.length) return;
  if (where.material_id !== undefined) conditions.unshift({ [Op.eq]: where.material_id });
  where.material_id = { [Op.and]: conditions };
};


module.exports = {
  stripFinancialFields,
  hideCostsUnlessAuthorized,
  getAreaInventoryScope,
  parseUuidList,
  parseIntList,
  applyMaterialCatalogFilters,
};
