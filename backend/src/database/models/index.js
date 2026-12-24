'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const { applyCoreAssociations } = require('./associations/core.associations');
const { applyTraceabilityAssociations } = require('./associations/traceability.associations');
const { applyWarehouseAssociations } = require('./associations/warehouse.associations');
const { applyExtrusionAssociations } = require('./associations/extrusion.associations');
const { applyProductionAssociations } = require('./associations/production.associations');

const db = {};

db.sequelize = sequelize;

// Core, Auth & Catalogs
db.Role = require('../../modules/roles/role.model')(sequelize);
db.Permission = require('../../modules/permissions/permission.model')(sequelize);
db.Area = require('../../modules/areas/area.model')(sequelize);
db.Subarea = require('../../modules/areas/subarea.model').initSubareaModel(sequelize);
db.User = require('../../modules/users/user.model')(sequelize);
db.Notification = require('../../modules/notifications/notification.model')(sequelize);
db.PasswordReset = require('../../modules/auth/passwordReset.model')(sequelize);
db.AuditLog = require('../../modules/audit/auditLog.model')(sequelize, DataTypes);
db.SystemSetting = require('../../modules/telares/models/systemSetting.model')(sequelize, DataTypes);

// QR & Traceability
db.QrBatch = require('../../modules/qrcodes/qrBatch.model')(sequelize, DataTypes);
db.QrCode = require('../../modules/qrcodes/qrCode.model')(sequelize, DataTypes);
db.QrIdentityRequest = require('../../modules/qrcodes/qrIdentityRequest.model')(sequelize, DataTypes);
db.QrIdentityRequestItem = require('../../modules/qrcodes/qrIdentityRequestItem.model')(sequelize, DataTypes);
db.TraceabilityEvent = require('../../modules/traceability/traceabilityEvent.model')(sequelize, DataTypes);
db.QrAreaAssignment = require('../../modules/traceability/qrAreaAssignment.model')(sequelize, DataTypes);
db.TraceableItem = require('../../modules/traceability/traceableItem.model')(sequelize, DataTypes);
db.TraceabilityMovement = require('../../modules/traceability/traceabilityMovement.model')(sequelize, DataTypes);
db.TraceabilityLink = require('../../modules/traceability/traceabilityLink.model')(sequelize, DataTypes);

// Materials, Suppliers & Warehouse
db.MaterialCode = require('../../modules/materials/materialCode.model')(sequelize, DataTypes);
db.MaterialFamily = require('../../modules/materials/materialFamily.model')(sequelize, DataTypes);
db.MaterialBrand = require('../../modules/materials/materialBrand.model')(sequelize, DataTypes);
db.MaterialType = require('../../modules/materials/materialType.model')(sequelize, DataTypes);
db.Location = require('../../modules/materials/location/location.model')(sequelize, DataTypes);
db.Material = require('../../modules/materials/material.model')(sequelize, DataTypes);
db.MaterialUnit = require('../../modules/materials/materialUnit.model')(sequelize, DataTypes);
db.Ranking = require('../../modules/materials/ranking.model')(sequelize, DataTypes);
db.Tag = require('../../modules/materials/tag.model')(sequelize, DataTypes);
db.MaterialTag = require('../../modules/materials/materialTag.model')(sequelize, DataTypes);
db.Supplier = require('../../modules/catalogs/supplier/supplier.model')(sequelize);
db.Inventory = require('../../modules/warehouse/inventory.model')(sequelize, DataTypes);
db.InventoryMovement = require('../../modules/warehouse/inventoryMovement.model')(sequelize, DataTypes);
db.Lote = require('../../modules/warehouse/lote.model')(sequelize, DataTypes);
db.TipoBaja = require('../../modules/warehouse/tipoBaja.model')(sequelize, DataTypes);
db.MaterialConsumption = require('../../modules/warehouse/materialConsumption.model')(sequelize, DataTypes);
db.MaterialConsumptionItem = require('../../modules/warehouse/materialConsumptionItem.model')(sequelize, DataTypes);
db.ConsumptionOrder = require('../../modules/warehouse/consumptionOrder.model')(sequelize, DataTypes);
db.ConsumptionOrderItem = require('../../modules/warehouse/consumptionOrderItem.model')(sequelize, DataTypes);
db.WipInventory = require('../../modules/warehouse/wipInventory.model')(sequelize, DataTypes);
db.WasteRequest = require('../../modules/warehouse/wasteRequest.model')(sequelize);

// Formulas & Mezclado
db.ProcessFormula = require('../../modules/formulas/processFormula.model')(sequelize, DataTypes);
db.ProcessFormulaItem = require('../../modules/formulas/processFormulaItem.model')(sequelize, DataTypes);
db.ProcessPreparation = require('../../modules/formulas/processPreparation.model')(sequelize, DataTypes);
db.ProcessPreparationInput = require('../../modules/formulas/processPreparationInput.model')(sequelize, DataTypes);

// Extrusion & PTI
db.Formula = require('../../modules/extrusion/models/formula.model')(sequelize, DataTypes);
db.FormulaIngredient = require('../../modules/extrusion/models/formulaIngredient.model')(sequelize, DataTypes);
db.Formula_Ingredients = db.FormulaIngredient; // Alias for requirement compatibility
db.PtiRack = require('../../modules/extrusion/models/ptiRack.model')(sequelize, DataTypes);
db.ExtruderQueue = require('../../modules/extrusion/models/extruderQueue.model')(sequelize, DataTypes);
db.ExtrusionScrapLog = require('../../modules/extrusion/models/extrusionScrapLog.model')(sequelize, DataTypes);
db.ExtrusionTransition = require('../../modules/extrusion/models/extrusionTransition.model')(sequelize, DataTypes);
db.ExtrusionProductionEntry = require('../../modules/extrusion/models/extrusionProductionEntry.model')(sequelize, DataTypes);
db.ExtrusionScrapAdjustment = require('../../modules/extrusion/models/extrusionScrapAdjustment.model')(sequelize, DataTypes);
db.ExtrusionShiftClosure = require('../../modules/extrusion/models/extrusionShiftClosure.model')(sequelize, DataTypes);
db.ExtrusionShiftSession = require('../../modules/extrusion/models/extrusionShiftSession.model')(sequelize, DataTypes);
db.ExtrusionShiftMixtureHandoff = require('../../modules/extrusion/models/extrusionShiftMixtureHandoff.model')(sequelize, DataTypes);
db.ExtrusionProductionAdjustment = sequelize.define('ExtrusionProductionAdjustment', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  production_entry_id: { type: DataTypes.INTEGER, allowNull: false },
  previous_pieces: { type: DataTypes.INTEGER, allowNull: false },
  corrected_pieces: { type: DataTypes.INTEGER, allowNull: false },
  previous_weight_kg: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
  corrected_weight_kg: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
  correction_reason: { type: DataTypes.TEXT, allowNull: false },
  corrected_by: { type: DataTypes.INTEGER, allowNull: true },
}, { tableName: 'extrusion_production_adjustments', timestamps: true, createdAt: true, updatedAt: false, underscored: true });
db.Silo = require('../../modules/extrusion/models/silo.model')(sequelize, DataTypes);
db.SiloReceiptLot = require('../../modules/extrusion/models/siloReceiptLot.model')(sequelize, DataTypes);
db.Extruder = require('../../modules/extrusion/models/extruder.model')(sequelize, DataTypes);
db.ExtruderFormula = require('../../modules/extrusion/models/extruderFormula.model')(sequelize, DataTypes);
db.PtiProduct = require('../../modules/extrusion/models/ptiProduct.model')(sequelize, DataTypes);

// Telares, Corte, Globo, Laminado & WIP Scrap
db.Loom = require('../../modules/telares/models/loom.model')(sequelize, DataTypes);
db.LoomPtiWip = require('../../modules/telares/models/loomPtiWip.model')(sequelize, DataTypes);
db.ProductionBom = require('../../modules/telares/models/productionBom.model')(sequelize, DataTypes);
db.ProductionBomItem = require('../../modules/telares/models/productionBomItem.model')(sequelize, DataTypes);
db.LoomRun = require('../../modules/telares/models/loomRun.model')(sequelize, DataTypes);
db.TelaresScrapLog = require('../../modules/telares/models/telaresScrapLog.model')(sequelize, DataTypes);
db.ViajeroRoll = require('../../modules/telares/models/viajeroRoll.model')(sequelize, DataTypes);
db.ViajeroRollOperatorSegment = require('../../modules/telares/models/viajeroRollOperatorSegment.model')(sequelize, DataTypes);
db.ViajeroRoutingLog = require('../../modules/telares/models/viajeroRoutingLog.model')(sequelize, DataTypes);
db.LoomBackflushConsumption = require('../../modules/telares/models/loomBackflushConsumption.model')(sequelize, DataTypes);
db.CorteLaminadoOrder = require('../../modules/corte/models/corteLaminadoOrder.model')(sequelize, DataTypes);
db.CorteLaminadoOrderItem = require('../../modules/corte/models/corteLaminadoOrderItem.model')(sequelize, DataTypes);
db.CutPartSpec = require('../../modules/corte/models/cutPartSpec.model')(sequelize, DataTypes);
db.BigBagModel = require('../../modules/corte/models/bigBagModel.model')(sequelize, DataTypes);
db.BigBagModelPart = require('../../modules/corte/models/bigBagModelPart.model')(sequelize, DataTypes);
db.CorteBundle = require('../../modules/corte/models/corteBundle.model')(sequelize, DataTypes);
db.GloboSpecification = require('../../modules/globo/models/globoSpecification.model')(sequelize, DataTypes);
db.GloboSpecificationMaterial = require('../../modules/globo/models/globoSpecificationMaterial.model')(sequelize, DataTypes);
db.LaminadoSpecification = require('../../modules/laminado/models/laminadoSpecification.model')(sequelize, DataTypes);
db.LaminadoSpecificationMaterial = require('../../modules/laminado/models/laminadoSpecificationMaterial.model')(sequelize, DataTypes);
db.AreaProcessScrapLog = require('../../modules/wip/areaProcessScrapLog.model')(sequelize, DataTypes);
db.TelaresScrapObservation = require('../../modules/wip/telaresScrapObservation.model')(sequelize, DataTypes);

// Register domain associations
applyCoreAssociations(db);
applyTraceabilityAssociations(db);
applyWarehouseAssociations(db);
applyExtrusionAssociations(db);
applyProductionAssociations(db);

module.exports = db;
