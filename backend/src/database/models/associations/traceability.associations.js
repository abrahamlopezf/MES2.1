'use strict';

function applyTraceabilityAssociations(db) {
  // QR Batch relations
  db.QrBatch.hasMany(db.QrCode, {
    foreignKey: 'batch_id',
    as: 'codes',
  });

  db.QrCode.belongsTo(db.QrBatch, {
    foreignKey: 'batch_id',
    as: 'batch',
  });

  db.QrBatch.belongsTo(db.User, {
    foreignKey: 'created_by',
    as: 'creator',
  });

  db.QrBatch.belongsTo(db.Area, {
    foreignKey: 'assigned_area_id',
    as: 'assignedArea',
  });

  // QR Code relations
  db.QrCode.belongsTo(db.Area, {
    foreignKey: 'assigned_area_id',
    as: 'assignedArea',
  });

  db.QrCode.belongsTo(db.User, {
    foreignKey: 'created_by',
    as: 'creator',
  });

  db.QrCode.hasMany(db.TraceabilityEvent, {
    foreignKey: 'qr_code_id',
    as: 'traceabilityEvents',
  });

  // Traceability Event relations
  db.TraceabilityEvent.belongsTo(db.QrCode, {
    foreignKey: 'qr_code_id',
    as: 'qrCode',
  });

  db.TraceabilityEvent.belongsTo(db.User, {
    foreignKey: 'performed_by',
    as: 'performedByUser',
  });

  db.TraceabilityEvent.belongsTo(db.User, {
    foreignKey: 'performed_by',
    as: 'user',
  });

  db.TraceabilityEvent.belongsTo(db.Area, {
    foreignKey: 'from_area_id',
    as: 'fromArea',
  });

  db.TraceabilityEvent.belongsTo(db.Area, {
    foreignKey: 'to_area_id',
    as: 'toArea',
  });

  // QR Area Assignments & Identity Requests
  db.QrCode.hasMany(db.QrAreaAssignment, {
    foreignKey: 'qr_code_id',
    as: 'area_assignments',
  });

  db.QrAreaAssignment.belongsTo(db.QrCode, {
    foreignKey: 'qr_code_id',
    as: 'qr_code',
  });

  db.Area.hasMany(db.QrAreaAssignment, {
    foreignKey: 'area_id',
    as: 'qr_assignments',
  });

  db.QrAreaAssignment.belongsTo(db.Area, {
    foreignKey: 'area_id',
    as: 'area',
  });

  db.User.hasMany(db.QrAreaAssignment, {
    foreignKey: 'assigned_to_user_id',
    as: 'assigned_qr_codes',
  });

  db.QrAreaAssignment.belongsTo(db.User, {
    foreignKey: 'assigned_to_user_id',
    as: 'assigned_user',
  });

  db.QrAreaAssignment.belongsTo(db.User, {
    foreignKey: 'created_by',
    as: 'creator',
  });

  db.QrAreaAssignment.belongsTo(db.User, {
    foreignKey: 'updated_by',
    as: 'updater',
  });

  db.Area.hasMany(db.QrIdentityRequest, { foreignKey: 'area_id', as: 'qr_identity_requests' });
  db.QrIdentityRequest.belongsTo(db.Area, { foreignKey: 'area_id', as: 'area' });
  db.User.hasMany(db.QrIdentityRequest, { foreignKey: 'requested_by', as: 'requested_qr_identity_requests' });
  db.QrIdentityRequest.belongsTo(db.User, { foreignKey: 'requested_by', as: 'requester' });
  db.User.hasMany(db.QrIdentityRequest, { foreignKey: 'delivered_by', as: 'delivered_qr_identity_requests' });
  db.QrIdentityRequest.belongsTo(db.User, { foreignKey: 'delivered_by', as: 'deliverer' });
  db.QrIdentityRequest.hasMany(db.QrIdentityRequestItem, { foreignKey: 'request_id', as: 'items' });
  db.QrIdentityRequestItem.belongsTo(db.QrIdentityRequest, { foreignKey: 'request_id', as: 'request' });
  db.QrIdentityRequestItem.belongsTo(db.QrCode, { foreignKey: 'qr_code_id', as: 'qr_code' });
  db.QrIdentityRequestItem.belongsTo(db.QrAreaAssignment, { foreignKey: 'qr_area_assignment_id', as: 'area_assignment' });

  // Traceable Items
  db.QrCode.hasOne(db.TraceableItem, {
    foreignKey: 'qr_code_id',
    as: 'traceable_item',
  });

  db.TraceableItem.belongsTo(db.QrCode, {
    foreignKey: 'qr_code_id',
    as: 'qr_code',
  });

  db.Material.hasMany(db.TraceableItem, {
    foreignKey: 'material_id',
    as: 'traceable_items',
  });

  db.TraceableItem.belongsTo(db.Material, {
    foreignKey: 'material_id',
    as: 'material',
  });

  db.Area.hasMany(db.TraceableItem, {
    foreignKey: 'origin_area_id',
    as: 'origin_traceable_items',
  });

  db.TraceableItem.belongsTo(db.Area, {
    foreignKey: 'origin_area_id',
    as: 'origin_area',
  });

  db.Area.hasMany(db.TraceableItem, {
    foreignKey: 'current_area_id',
    as: 'current_traceable_items',
  });

  db.TraceableItem.belongsTo(db.Area, {
    foreignKey: 'current_area_id',
    as: 'current_area',
  });

  db.TraceableItem.belongsTo(db.User, {
    foreignKey: 'created_by',
    as: 'creator',
  });

  db.TraceableItem.belongsTo(db.User, {
    foreignKey: 'updated_by',
    as: 'updater',
  });

  // Traceability Movements
  db.TraceableItem.hasMany(db.TraceabilityMovement, {
    foreignKey: 'traceable_item_id',
    as: 'movements',
  });

  db.TraceabilityMovement.belongsTo(db.TraceableItem, {
    foreignKey: 'traceable_item_id',
    as: 'traceable_item',
  });

  db.QrCode.hasMany(db.TraceabilityMovement, {
    foreignKey: 'qr_code_id',
    as: 'traceability_movements',
  });

  db.TraceabilityMovement.belongsTo(db.QrCode, {
    foreignKey: 'qr_code_id',
    as: 'qr_code',
  });

  db.Area.hasMany(db.TraceabilityMovement, {
    foreignKey: 'from_area_id',
    as: 'traceability_movements_from',
  });

  db.TraceabilityMovement.belongsTo(db.Area, {
    foreignKey: 'from_area_id',
    as: 'from_area',
  });

  db.Area.hasMany(db.TraceabilityMovement, {
    foreignKey: 'to_area_id',
    as: 'traceability_movements_to',
  });

  db.TraceabilityMovement.belongsTo(db.Area, {
    foreignKey: 'to_area_id',
    as: 'to_area',
  });

  db.TraceabilityMovement.belongsTo(db.User, {
    foreignKey: 'performed_by',
    as: 'performer',
  });

  // Traceability Links
  db.TraceableItem.hasMany(db.TraceabilityLink, {
    foreignKey: 'parent_traceable_item_id',
    as: 'child_links',
  });

  db.TraceabilityLink.belongsTo(db.TraceableItem, {
    foreignKey: 'parent_traceable_item_id',
    as: 'parent_traceable_item',
  });

  db.TraceableItem.hasMany(db.TraceabilityLink, {
    foreignKey: 'child_traceable_item_id',
    as: 'parent_links',
  });

  db.TraceabilityLink.belongsTo(db.TraceableItem, {
    foreignKey: 'child_traceable_item_id',
    as: 'child_traceable_item',
  });

  db.QrCode.hasMany(db.TraceabilityLink, {
    foreignKey: 'parent_qr_code_id',
    as: 'child_qr_links',
  });

  db.TraceabilityLink.belongsTo(db.QrCode, {
    foreignKey: 'parent_qr_code_id',
    as: 'parent_qr_code',
  });

  db.QrCode.hasMany(db.TraceabilityLink, {
    foreignKey: 'child_qr_code_id',
    as: 'parent_qr_links',
  });

  db.TraceabilityLink.belongsTo(db.QrCode, {
    foreignKey: 'child_qr_code_id',
    as: 'child_qr_code',
  });

  db.Area.hasMany(db.TraceabilityLink, {
    foreignKey: 'process_area_id',
    as: 'traceability_process_links',
  });

  db.TraceabilityLink.belongsTo(db.Area, {
    foreignKey: 'process_area_id',
    as: 'process_area',
  });

  db.TraceabilityLink.belongsTo(db.User, {
    foreignKey: 'created_by',
    as: 'creator',
  });
}

module.exports = { applyTraceabilityAssociations };
