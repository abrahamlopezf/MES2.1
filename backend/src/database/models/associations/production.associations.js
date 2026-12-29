'use strict';

function applyProductionAssociations(db) {
  // Loom & WIP
  db.Loom.belongsTo(db.Subarea, { foreignKey: 'subarea_id', as: 'subarea' });
  db.Loom.hasMany(db.LoomPtiWip, { foreignKey: 'loom_id', as: 'ptiWipItems' });
  db.LoomPtiWip.belongsTo(db.Loom, { foreignKey: 'loom_id', as: 'loom' });
  db.LoomPtiWip.belongsTo(db.PtiProduct, { foreignKey: 'pti_product_id', as: 'ptiProduct' });
  db.LoomPtiWip.belongsTo(db.PtiRack, { foreignKey: 'source_rack_id', as: 'sourceRack' });
  db.LoomPtiWip.belongsTo(db.Subarea, { foreignKey: 'destination_subarea_id', as: 'destinationSubarea' });
  db.ProductionBom.belongsTo(db.Subarea, { foreignKey: 'subarea_id', as: 'subarea' });

  db.Loom.belongsTo(db.PtiRack, { foreignKey: 'active_warp_rack_id', as: 'warpRack' });
  db.Loom.belongsTo(db.PtiRack, { foreignKey: 'active_weft_rack_id', as: 'weftRack' });
  db.Loom.belongsTo(db.ProductionBom, { foreignKey: 'current_bom_id', as: 'currentBom' });
  db.Loom.hasMany(db.LoomRun, { foreignKey: 'loom_id', as: 'runs' });
  db.Loom.hasMany(db.TelaresScrapLog, { foreignKey: 'loom_id', as: 'scrapLogs' });
  db.TelaresScrapLog.belongsTo(db.Loom, { foreignKey: 'loom_id', as: 'loom' });
  db.TelaresScrapLog.belongsTo(db.User, { foreignKey: 'recorded_by', as: 'recorder' });
  db.TelaresScrapLog.belongsTo(db.User, { foreignKey: 'updated_by', as: 'updater' });

  // BOM Associations
  db.ProductionBom.hasMany(db.ProductionBomItem, { foreignKey: 'bom_id', as: 'items' });
  db.ProductionBomItem.belongsTo(db.ProductionBom, { foreignKey: 'bom_id', as: 'bom' });
  db.ProductionBomItem.belongsTo(db.PtiProduct, { foreignKey: 'pti_product_id', as: 'ptiProduct' });
  db.ProductionBomItem.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });

  // LoomRun Associations
  db.LoomRun.belongsTo(db.Loom, { foreignKey: 'loom_id', as: 'loom' });
  db.LoomRun.belongsTo(db.ProductionBom, { foreignKey: 'bom_id', as: 'bom' });
  db.LoomRun.belongsTo(db.User, { foreignKey: 'operator_id', as: 'operator' });
  db.LoomRun.belongsTo(db.PtiRack, { foreignKey: 'warp_rack_id', as: 'warpRack' });
  db.LoomRun.belongsTo(db.PtiRack, { foreignKey: 'weft_rack_id', as: 'weftRack' });
  db.LoomRun.hasMany(db.ViajeroRoll, { foreignKey: 'run_id', as: 'rolls' });

  // ViajeroRoll & CorteLaminadoOrder Associations
  db.ViajeroRoll.belongsTo(db.LoomRun, { foreignKey: 'run_id', as: 'run' });
  db.ViajeroRoll.belongsTo(db.Loom, { foreignKey: 'loom_id', as: 'loom' });
  db.ViajeroRoll.belongsTo(db.ProductionBom, { foreignKey: 'bom_id', as: 'bom' });
  db.ViajeroRoll.belongsTo(db.QrCode, { foreignKey: 'virgin_qr_code_id', as: 'identityQr' });
  db.QrCode.hasOne(db.ViajeroRoll, { foreignKey: 'virgin_qr_code_id', as: 'telaresRoll' });
  db.ViajeroRoll.belongsTo(db.User, { foreignKey: 'operator_id', as: 'operator' });
  db.ViajeroRoll.belongsTo(db.User, { foreignKey: 'shift_supervisor_id', as: 'shiftSupervisor' });
  db.ViajeroRoll.hasMany(db.ViajeroRollOperatorSegment, { foreignKey: 'viajero_roll_id', as: 'operatorSegments' });
  db.ViajeroRoll.hasMany(db.ViajeroRoutingLog, { foreignKey: 'viajero_roll_id', as: 'routingLogs' });
  db.ViajeroRoll.hasMany(db.LoomBackflushConsumption, { foreignKey: 'viajero_roll_id', as: 'consumptions' });
  db.CorteLaminadoOrder.hasMany(db.CorteLaminadoOrderItem, { foreignKey: 'order_id', as: 'items' });
  db.CorteLaminadoOrderItem.belongsTo(db.CorteLaminadoOrder, { foreignKey: 'order_id', as: 'order' });
  db.CorteLaminadoOrderItem.belongsTo(db.ViajeroRoll, { foreignKey: 'roll_id', as: 'roll' });
  db.CorteLaminadoOrder.belongsTo(db.User, { foreignKey: 'requested_by', as: 'requester' });
  db.CorteLaminadoOrderItem.belongsTo(db.User, { foreignKey: 'picked_by', as: 'picker' });

  // ViajeroRoutingLog Associations
  db.ViajeroRoutingLog.belongsTo(db.ViajeroRoll, { foreignKey: 'viajero_roll_id', as: 'roll' });
  db.ViajeroRoutingLog.belongsTo(db.User, { foreignKey: 'operator_id', as: 'operator' });
  db.ViajeroRoutingLog.belongsTo(db.Area, { foreignKey: 'area_id', as: 'area' });

  // LoomBackflushConsumption Associations
  db.LoomBackflushConsumption.belongsTo(db.ViajeroRoll, { foreignKey: 'viajero_roll_id', as: 'roll' });
  db.LoomBackflushConsumption.belongsTo(db.LoomRun, { foreignKey: 'loom_run_id', as: 'run' });
  db.LoomBackflushConsumption.belongsTo(db.PtiRack, { foreignKey: 'rack_id', as: 'rack' });
  db.LoomBackflushConsumption.belongsTo(db.PtiProduct, { foreignKey: 'pti_product_id', as: 'ptiProduct' });
  db.LoomBackflushConsumption.belongsTo(db.LoomPtiWip, { foreignKey: 'source_loom_wip_item_id', as: 'sourceWipItem' });

  db.ViajeroRollOperatorSegment.belongsTo(db.ViajeroRoll, { foreignKey: 'viajero_roll_id', as: 'roll' });
  db.ViajeroRollOperatorSegment.belongsTo(db.User, { foreignKey: 'operator_id', as: 'operator' });
  db.ViajeroRollOperatorSegment.belongsTo(db.User, { foreignKey: 'recorded_by', as: 'recordedBy' });

  // Globo, Laminado & WIP Scrap
  db.GloboSpecification.hasMany(db.GloboSpecificationMaterial, { foreignKey: 'globo_spec_id', as: 'materials' });
  db.GloboSpecificationMaterial.belongsTo(db.GloboSpecification, { foreignKey: 'globo_spec_id', as: 'specification' });
  db.GloboSpecificationMaterial.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });

  db.LaminadoSpecification.hasMany(db.LaminadoSpecificationMaterial, { foreignKey: 'laminado_spec_id', as: 'materials' });
  db.CorteLaminadoOrder.belongsTo(db.LaminadoSpecification, { foreignKey: 'target_specification_id', as: 'targetSpecification' });
  db.CorteLaminadoOrder.belongsTo(db.GloboSpecification, { foreignKey: 'target_globo_specification_id', as: 'targetGloboSpecification' });
  db.LaminadoSpecificationMaterial.belongsTo(db.LaminadoSpecification, { foreignKey: 'laminado_spec_id', as: 'specification' });
  db.LaminadoSpecificationMaterial.belongsTo(db.Material, { foreignKey: 'material_id', as: 'material' });

  db.AreaProcessScrapLog.belongsTo(db.Area, { foreignKey: 'area_id', as: 'area' });
  db.AreaProcessScrapLog.belongsTo(db.ViajeroRoll, { foreignKey: 'viajero_roll_id', as: 'roll' });
  db.AreaProcessScrapLog.belongsTo(db.QrCode, { foreignKey: 'source_qr_code_id', as: 'sourceQr' });
  db.AreaProcessScrapLog.belongsTo(db.QrCode, { foreignKey: 'output_qr_code_id', as: 'outputQr' });
  db.AreaProcessScrapLog.belongsTo(db.User, { foreignKey: 'recorded_by', as: 'recorder' });
  db.TelaresScrapObservation.belongsTo(db.ViajeroRoll, { foreignKey: 'viajero_roll_id', as: 'roll' });
  db.TelaresScrapObservation.belongsTo(db.QrCode, { foreignKey: 'source_qr_code_id', as: 'sourceQr' });
  db.TelaresScrapObservation.belongsTo(db.Area, { foreignKey: 'detecting_area_id', as: 'detectingArea' });
  db.TelaresScrapObservation.belongsTo(db.User, { foreignKey: 'recorded_by', as: 'recorder' });

  // Corte Catalogs (Piezas & BigBag Models BOM) & QR Bundles
  db.BigBagModel.hasMany(db.BigBagModelPart, { foreignKey: 'bigbag_model_id', as: 'parts' });
  db.BigBagModelPart.belongsTo(db.BigBagModel, { foreignKey: 'bigbag_model_id', as: 'model' });
  db.BigBagModelPart.belongsTo(db.CutPartSpec, { foreignKey: 'cut_part_spec_id', as: 'partSpec' });
  db.CutPartSpec.hasMany(db.BigBagModelPart, { foreignKey: 'cut_part_spec_id', as: 'modelUsages' });

  db.CorteBundle.belongsTo(db.CutPartSpec, { foreignKey: 'cut_part_spec_id', as: 'partSpec' });
  db.CorteBundle.belongsTo(db.BigBagModel, { foreignKey: 'bigbag_model_id', as: 'bigBagModel' });
  db.CorteBundle.belongsTo(db.ViajeroRoll, { foreignKey: 'source_roll_id', as: 'sourceRoll' });
  db.CorteBundle.belongsTo(db.QrCode, { foreignKey: 'virgin_qr_code_id', as: 'identityQr' });
  db.CorteBundle.belongsTo(db.User, { foreignKey: 'operator_id', as: 'operator' });
  db.ViajeroRoll.hasMany(db.CorteBundle, { foreignKey: 'source_roll_id', as: 'corteBundles' });
}

module.exports = { applyProductionAssociations };
