'use strict';

function applyExtrusionAssociations(db) {
  // Silos & Receipt Lots
  db.InventoryMovement.belongsTo(db.Silo, { foreignKey: 'silo_id', as: 'silo' });
  db.Silo.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });
  db.Silo.belongsTo(db.Tag, {
    foreignKey: 'material_tag_id',
    as: 'materialTag',
  });
  db.Silo.hasMany(db.SiloReceiptLot, { foreignKey: 'silo_id', as: 'receiptLots' });
  db.SiloReceiptLot.belongsTo(db.Silo, { foreignKey: 'silo_id', as: 'silo' });
  db.SiloReceiptLot.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });
  db.SiloReceiptLot.belongsTo(db.Inventory, { foreignKey: 'inventory_id', as: 'inventory' });
  db.SiloReceiptLot.belongsTo(db.InventoryMovement, { foreignKey: 'source_inventory_movement_id', as: 'receiptMovement' });
  db.SiloReceiptLot.hasMany(db.ProcessPreparationInput, { foreignKey: 'source_silo_receipt_lot_id', as: 'consumptionInputs' });
  db.ProcessPreparationInput.belongsTo(db.SiloReceiptLot, { foreignKey: 'source_silo_receipt_lot_id', as: 'siloReceiptLot' });
  db.InventoryMovement.belongsTo(db.SiloReceiptLot, { foreignKey: 'source_silo_receipt_lot_id', as: 'siloReceiptLot' });

  // Extruder <-> Formula (Compatibility Matrix)
  db.Extruder.belongsToMany(db.Formula, {
    through: db.ExtruderFormula,
    foreignKey: 'extruder_id',
    otherKey: 'formula_id',
    as: 'allowedFormulas',
  });
  db.Formula.belongsToMany(db.Extruder, {
    through: db.ExtruderFormula,
    foreignKey: 'formula_id',
    otherKey: 'extruder_id',
    as: 'allowedExtrudersRel',
  });

  // Extruder -> Queues
  db.Extruder.hasMany(db.ExtruderQueue, {
    foreignKey: 'extruder_id',
    as: 'queues',
  });
  db.ExtruderQueue.belongsTo(db.Extruder, {
    foreignKey: 'extruder_id',
    as: 'extruder',
  });

  // Formula -> Ingredients
  db.Formula.hasMany(db.FormulaIngredient, {
    foreignKey: 'formula_id',
    as: 'ingredients',
  });
  db.FormulaIngredient.belongsTo(db.Formula, {
    foreignKey: 'formula_id',
    as: 'formula',
  });
  db.FormulaIngredient.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });
  db.FormulaIngredient.belongsTo(db.Tag, {
    foreignKey: 'equivalence_tag_id',
    as: 'equivalenceTag',
  });

  // PtiRack & ExtruderQueue
  db.PtiRack.belongsTo(db.Material, {
    foreignKey: 'current_pti_type_id',
    as: 'currentPtiType',
  });
  db.ExtruderQueue.belongsTo(db.Formula, {
    foreignKey: 'formula_id',
    as: 'formula',
  });
  db.ExtruderQueue.belongsTo(db.ConsumptionOrder, {
    foreignKey: 'consumption_order_id',
    as: 'consumptionOrder',
  });
  db.ExtruderQueue.belongsTo(db.ProcessPreparation, {
    foreignKey: 'process_preparation_id',
    as: 'preparation',
  });
  db.ProcessPreparation.hasMany(db.ExtruderQueue, {
    foreignKey: 'process_preparation_id',
    as: 'extrusionQueues',
  });

  // Production Entries, Adjustments, Transitions & Shifts
  db.ProcessPreparation.hasMany(db.ExtrusionProductionEntry, {
    foreignKey: 'process_preparation_id',
    as: 'productionEntries',
  });
  db.ExtrusionProductionEntry.belongsTo(db.ProcessPreparation, {
    foreignKey: 'process_preparation_id',
    as: 'preparation',
  });
  db.ExtrusionProductionEntry.belongsTo(db.ExtruderQueue, {
    foreignKey: 'queue_id',
    as: 'queue',
  });
  db.ExtruderQueue.hasMany(db.ExtrusionProductionEntry, {
    foreignKey: 'queue_id',
    as: 'productionEntries',
  });
  db.Extruder.hasMany(db.ExtrusionProductionEntry, {
    foreignKey: 'extruder_id',
    as: 'productionEntries',
  });
  db.ExtrusionProductionEntry.belongsTo(db.Extruder, {
    foreignKey: 'extruder_id',
    as: 'extruder',
  });
  db.PtiRack.hasMany(db.ExtrusionProductionEntry, {
    foreignKey: 'rack_id',
    as: 'productionEntries',
  });
  db.ExtrusionProductionEntry.belongsTo(db.PtiRack, {
    foreignKey: 'rack_id',
    as: 'rack',
  });
  db.ExtrusionProductionEntry.hasMany(db.ExtrusionProductionAdjustment, {
    foreignKey: 'production_entry_id',
    as: 'adjustments',
  });
  db.ExtrusionProductionAdjustment.belongsTo(db.ExtrusionProductionEntry, {
    foreignKey: 'production_entry_id',
    as: 'productionEntry',
  });
  db.Extruder.hasMany(db.ExtrusionTransition, { foreignKey: 'extruder_id', as: 'transitions' });
  db.ExtrusionTransition.belongsTo(db.Extruder, { foreignKey: 'extruder_id', as: 'extruder' });
  db.ExtrusionTransition.belongsTo(db.ExtruderQueue, { foreignKey: 'from_queue_id', as: 'fromQueue' });
  db.ExtrusionTransition.belongsTo(db.ExtruderQueue, { foreignKey: 'to_queue_id', as: 'toQueue' });
  db.Extruder.hasMany(db.ExtrusionShiftClosure, { foreignKey: 'extruder_id', as: 'shiftClosures' });
  db.ExtrusionShiftClosure.belongsTo(db.Extruder, { foreignKey: 'extruder_id', as: 'extruder' });
  db.ExtrusionShiftSession.belongsTo(db.User, { foreignKey: 'supervisor_id', as: 'supervisor' });
  db.ExtrusionShiftSession.belongsTo(db.User, { foreignKey: 'closed_by', as: 'closedBy' });
  db.ExtrusionShiftSession.hasMany(db.PtiRack, { foreignKey: 'custody_shift_session_id', as: 'custodyRacks' });
  db.ExtrusionShiftMixtureHandoff.belongsTo(db.ExtrusionShiftSession, { foreignKey: 'from_shift_session_id', as: 'fromShift' });
  db.ExtrusionShiftMixtureHandoff.belongsTo(db.ExtrusionShiftSession, { foreignKey: 'to_shift_session_id', as: 'toShift' });
  db.ExtrusionShiftMixtureHandoff.belongsTo(db.Extruder, { foreignKey: 'extruder_id', as: 'extruder' });
  db.ExtrusionShiftMixtureHandoff.belongsTo(db.ExtruderQueue, { foreignKey: 'queue_id', as: 'queue' });
  db.ExtrusionShiftMixtureHandoff.belongsTo(db.Formula, { foreignKey: 'formula_id', as: 'formula' });
  db.PtiRack.belongsTo(db.Subarea, { foreignKey: 'destination_subarea_id', as: 'destinationSubarea' });
  db.ExtrusionProductionEntry.belongsTo(db.Subarea, { foreignKey: 'destination_subarea_id', as: 'destinationSubarea' });

  // Extrusion Scrap
  db.ExtrusionTransition.hasMany(db.ExtrusionScrapLog, {
    foreignKey: 'transition_id',
    as: 'scrapItems',
  });
  db.ExtrusionScrapLog.belongsTo(db.ExtrusionTransition, {
    foreignKey: 'transition_id',
    as: 'transition',
  });
  db.ExtrusionScrapLog.hasMany(db.ExtrusionScrapAdjustment, {
    foreignKey: 'scrap_log_id',
    as: 'adjustments',
  });
  db.ExtrusionScrapAdjustment.belongsTo(db.ExtrusionScrapLog, {
    foreignKey: 'scrap_log_id',
    as: 'scrap',
  });
  db.ExtrusionScrapLog.belongsTo(db.User, {
    foreignKey: 'logged_by',
    as: 'operator',
  });

  // PTI Products Catalog
  db.Extruder.hasMany(db.PtiProduct, { foreignKey: 'extrusion_machine_id', as: 'ptiProducts' });
  db.PtiProduct.belongsTo(db.Extruder, { foreignKey: 'extrusion_machine_id', as: 'extrusionMachine' });
  db.Formula.hasMany(db.PtiProduct, {
    foreignKey: 'formula_id',
    as: 'ptiProducts',
  });
  db.PtiProduct.belongsTo(db.Formula, {
    foreignKey: 'formula_id',
    as: 'formula',
  });
  db.PtiProduct.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });
  db.PtiProduct.hasMany(db.ExtrusionProductionEntry, {
    foreignKey: 'pti_product_id',
    as: 'productionEntries',
  });
  db.ExtrusionProductionEntry.belongsTo(db.PtiProduct, {
    foreignKey: 'pti_product_id',
    as: 'ptiProduct',
  });
  db.PtiRack.belongsTo(db.PtiProduct, {
    foreignKey: 'current_pti_product_id',
    as: 'currentPtiProduct',
  });
}

module.exports = { applyExtrusionAssociations };
