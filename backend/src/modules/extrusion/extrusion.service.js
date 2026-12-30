'use strict';

/**
 * Extrusion Service Facade — composes 6 cohesive domain sub-services
 * while preserving 100% backward compatibility and method bindings.
 */
const extrusionMixtureMethods = require('./services/extrusionMixture.service');
const extrusionQueueMethods = require('./services/extrusionQueue.service');
const extrusionOutputMethods = require('./services/extrusionOutput.service');
const extrusionScrapValuationMethods = require('./services/extrusionScrapValuation.service');
const extrusionShiftMethods = require('./services/extrusionShift.service');
const extrusionCatalogSilosMethods = require('./services/extrusionCatalogSilos.service');

class ExtrusionService {}

Object.assign(
  ExtrusionService.prototype,
  extrusionMixtureMethods,
  extrusionQueueMethods,
  extrusionOutputMethods,
  extrusionScrapValuationMethods,
  extrusionShiftMethods,
  extrusionCatalogSilosMethods,
);

module.exports = new ExtrusionService();
