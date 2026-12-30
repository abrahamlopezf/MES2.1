'use strict';

/**
 * Telares Service Facade — composes cohesive domain sub-services
 * while preserving 100% backward compatibility and method bindings.
 */
const telaresCatalogMethods = require('./services/telaresCatalog.service');
const telaresCreelMethods = require('./services/telaresCreel.service');
const telaresProductionMethods = require('./services/telaresProduction.service');
const telaresViajeroMethods = require('./services/telaresViajero.service');

class TelaresService {}

Object.assign(
  TelaresService.prototype,
  telaresCatalogMethods,
  telaresCreelMethods,
  telaresProductionMethods,
  telaresViajeroMethods,
);

module.exports = new TelaresService();
