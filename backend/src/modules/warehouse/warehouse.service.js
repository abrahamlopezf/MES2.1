'use strict';

/**
 * Warehouse Service Facade — delegates to cohesive domain sub-services
 * while preserving 100% backward compatibility for all consumers.
 */
const models = require('../../database/models');
const { getAreaInventoryScope, hideCostsUnlessAuthorized } = require('./services/warehouse.helpers');
const { getInventory, getAreaInventory, getMaterialLotes, getLoteDetails, changeLocation, getActiveTipoBaja } = require('./services/warehouseInventory.service');
const { disposeLotes, requestDisposeLotes, getWasteRequest, resolveWasteRequest, getNextConsumptionOrderNumber: getNextConsumptionOrderNumberBase, consumeMaterials } = require('./services/warehouseDispatch.service');
const { manualEntry } = require('./services/warehouseReception.service');
const { getDashboardMetrics, getMermaScrapReport, getMermaScrapDetails, getLowStockReport } = require('./services/warehouseAnalytics.service');

const getNextConsumptionOrderNumber = () => getNextConsumptionOrderNumberBase(models);

module.exports = {
  getInventory,
  getMaterialLotes,
  disposeLotes,
  getNextConsumptionOrderNumber,
  consumeMaterials,
  changeLocation,
  getLoteDetails,
  getDashboardMetrics,
  getAreaInventory,
  getAreaInventoryScope,
  hideCostsUnlessAuthorized,
  getLowStockReport,
  manualEntry,
  getMermaScrapReport,
  getMermaScrapDetails,
  requestDisposeLotes,
  getWasteRequest,
  resolveWasteRequest,
  getActiveTipoBaja,
};
