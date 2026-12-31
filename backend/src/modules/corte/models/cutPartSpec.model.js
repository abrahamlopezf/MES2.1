'use strict';

module.exports = (sequelize, DataTypes) => sequelize.define('CutPartSpec', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  code: { type: DataTypes.STRING(60), allowNull: false, unique: true },
  name: { type: DataTypes.STRING(180), allowNull: false },
  part_category: { type: DataTypes.STRING(40), allowNull: false, defaultValue: 'OTRO' },
  is_universal: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  required_material_route: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'CUALQUIERA' },
  width_cm: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  length_cm: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  tolerance_cm: { type: DataTypes.DECIMAL(6, 2), allowNull: true },
  default_bundle_size: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 50 },
  destination_area_code: { type: DataTypes.STRING(40), allowNull: false, defaultValue: 'CONFECCION' },
  optional_materials: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  notes: { type: DataTypes.TEXT, allowNull: true },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.INTEGER, allowNull: true },
  updated_by: { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'cut_part_specs',
  timestamps: true,
  underscored: true,
});
