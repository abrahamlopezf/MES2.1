'use strict';

/**
 * Traceability Service Facade — delegates to cohesive domain sub-services
 * while preserving 100% backward compatibility for all consumers.
 */
const { scanQrCode } = require('./services/qrScan.service');
const { assignQrCodesToArea, registerRawMaterialEntry } = require('./services/qrAssignment.service');
const { warehouseTransfer } = require('./services/warehouseTransfer.service');
const { prepareProcessFormula } = require('./services/processPreparation.service');
const { receiveInArea, startProcessRun, registerProcessOutputToRack } = require('./services/processExecution.service');

module.exports = {
  scanQrCode,
  assignQrCodesToArea,
  registerRawMaterialEntry,
  warehouseTransfer,
  prepareProcessFormula,
  receiveInArea,
  startProcessRun,
  registerProcessOutputToRack,
};
