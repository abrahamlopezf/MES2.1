'use strict';

module.exports = (sequelize, DataTypes) => sequelize.define('BigBagModel', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  code: { type: DataTypes.STRING(60), allowNull: false, unique: true },
  name: { type: DataTypes.STRING(180), allowNull: false },
  capacity_kg: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  dimensions_label: { type: DataTypes.STRING(100), allowNull: true },
  customer_name: { type: DataTypes.STRING(160), allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  created_by: { type: DataTypes.INTEGER, allowNull: true },
  updated_by: { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'bigbag_models',
  timestamps: true,
  underscored: true,
});
