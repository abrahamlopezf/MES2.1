'use strict';

module.exports = (sequelize, DataTypes) => sequelize.define('CorteBundle', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  bundle_code: { type: DataTypes.STRING(60), allowNull: false, unique: true },
  qr_code: { type: DataTypes.STRING(100), allowNull: false, unique: true },
  virgin_qr_code_id: { type: DataTypes.INTEGER, allowNull: false, unique: true },
  cut_part_spec_id: { type: DataTypes.INTEGER, allowNull: false },
  bigbag_model_id: { type: DataTypes.INTEGER, allowNull: true },
  source_roll_id: { type: DataTypes.INTEGER, allowNull: false },
  pieces_count: { type: DataTypes.INTEGER, allowNull: false },
  meters_consumed: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  weight_kg: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  scrap_weight_kg: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
  roll_remnant_meters: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  status: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'DISPONIBLE' },
  shift_number: { type: DataTypes.INTEGER, allowNull: true },
  operator_id: { type: DataTypes.INTEGER, allowNull: false },
  notes: { type: DataTypes.TEXT, allowNull: true },
  metadata: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
}, {
  tableName: 'corte_bundles',
  timestamps: true,
  underscored: true,
});
