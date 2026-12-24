'use strict';

function applyWarehouseAssociations(db) {
  // Warehouse & Lotes
  db.Lote.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });

  db.Material.hasMany(db.Lote, {
    foreignKey: 'material_id',
    as: 'lotes',
  });

  db.Lote.belongsTo(db.User, {
    foreignKey: 'user_id',
    as: 'user',
  });

  db.Lote.belongsTo(db.QrCode, {
    foreignKey: 'qr_id',
    as: 'qr_code',
  });

  db.Lote.belongsTo(db.Location, {
    foreignKey: 'location_id',
    as: 'location',
  });

  db.Supplier.hasMany(db.Lote, {
    foreignKey: 'supplier_id',
    as: 'lotes',
  });
  db.Lote.belongsTo(db.Supplier, {
    foreignKey: 'supplier_id',
    as: 'supplier',
  });

  // Waste Requests
  db.WasteRequest.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });

  db.WasteRequest.belongsTo(db.TipoBaja, {
    foreignKey: 'tipo_baja_id',
    as: 'tipoBaja',
  });

  db.WasteRequest.belongsTo(db.User, {
    foreignKey: 'requested_by',
    as: 'requester',
  });

  db.WasteRequest.belongsTo(db.User, {
    foreignKey: 'resolved_by',
    as: 'resolver',
  });

  // Inventory & Movements
  db.Inventory.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });

  db.Material.hasOne(db.Inventory, {
    foreignKey: 'material_id',
    as: 'inventory',
  });

  db.InventoryMovement.belongsTo(db.Inventory, {
    foreignKey: 'inventory_id',
    as: 'inventory',
  });

  db.InventoryMovement.belongsTo(db.Location, {
    foreignKey: 'from_location_id',
    as: 'fromLocation',
  });

  db.InventoryMovement.belongsTo(db.Area, { foreignKey: 'area_id', as: 'costArea' });
  db.InventoryMovement.belongsTo(db.ConsumptionOrder, { foreignKey: 'consumption_order_id', as: 'consumptionOrder' });
  db.InventoryMovement.belongsTo(db.ConsumptionOrderItem, { foreignKey: 'consumption_order_item_id', as: 'consumptionOrderItem' });
  db.InventoryMovement.belongsTo(db.ProcessPreparation, { foreignKey: 'process_preparation_id', as: 'preparation' });

  db.Inventory.hasMany(db.InventoryMovement, {
    foreignKey: 'inventory_id',
    as: 'movements',
  });

  // Material Consumptions & ODC
  db.MaterialConsumption.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.MaterialConsumption.hasMany(db.MaterialConsumptionItem, { foreignKey: 'consumption_id', as: 'items' });

  db.ConsumptionOrder.belongsTo(db.User, { foreignKey: 'requested_by', as: 'requester' });
  db.ConsumptionOrder.belongsTo(db.User, { foreignKey: 'resolved_by', as: 'resolver' });
  db.ConsumptionOrder.belongsTo(db.Area, { foreignKey: 'requesting_area_id', as: 'requesting_area' });
  db.ConsumptionOrder.belongsTo(db.QrCode, { foreignKey: 'qr_code_id', as: 'qr_code' });
  db.ConsumptionOrder.hasMany(db.ConsumptionOrderItem, { foreignKey: 'order_id', as: 'items' });

  db.ConsumptionOrderItem.belongsTo(db.ConsumptionOrder, { foreignKey: 'order_id', as: 'order' });
  db.ConsumptionOrderItem.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });
  db.ConsumptionOrderItem.belongsTo(db.Lote, { foreignKey: 'lote_id', as: 'lote' });
  db.ConsumptionOrderItem.belongsTo(db.MaterialUnit, { foreignKey: 'unit_id', as: 'unit' });
  db.ConsumptionOrderItem.belongsTo(db.QrCode, { foreignKey: 'child_qr_id', as: 'child_qr' });
  db.QrCode.hasOne(db.ConsumptionOrderItem, { foreignKey: 'child_qr_id', as: 'consumption_order_item' });

  // Formulas & Mezclado
  db.ProcessFormula.hasMany(db.ProcessFormulaItem, {
    foreignKey: 'formula_id',
    as: 'items',
  });
  db.ProcessFormulaItem.belongsTo(db.ProcessFormula, {
    foreignKey: 'formula_id',
    as: 'formula',
  });
  db.ProcessFormulaItem.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });
  db.ProcessFormula.belongsTo(db.Area, {
    foreignKey: 'target_area_id',
    as: 'target_area',
  });

  db.ProcessPreparation.belongsTo(db.ProcessFormula, {
    foreignKey: 'formula_id',
    as: 'formula',
  });
  db.ProcessPreparation.hasMany(db.ProcessPreparationInput, {
    foreignKey: 'preparation_id',
    as: 'inputs',
  });
  db.ProcessPreparationInput.belongsTo(db.ProcessPreparation, {
    foreignKey: 'preparation_id',
    as: 'preparation',
  });
  db.ProcessPreparationInput.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });
  db.ProcessPreparationInput.belongsTo(db.Lote, { foreignKey: 'source_lote_id', as: 'sourceLot' });
  db.ProcessPreparationInput.belongsTo(db.Silo, { foreignKey: 'source_silo_id', as: 'sourceSilo' });
  db.ProcessPreparationInput.belongsTo(db.QrCode, { foreignKey: 'source_qr_code_id', as: 'sourceQrCode' });
  db.ProcessPreparationInput.belongsTo(db.TraceableItem, { foreignKey: 'source_traceable_item_id', as: 'sourceTraceableItem' });
}

module.exports = { applyWarehouseAssociations };
