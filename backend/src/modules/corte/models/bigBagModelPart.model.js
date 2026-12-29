'use strict';

module.exports = (sequelize, DataTypes) => sequelize.define('BigBagModelPart', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  bigbag_model_id: { type: DataTypes.INTEGER, allowNull: false },
  cut_part_spec_id: { type: DataTypes.INTEGER, allowNull: false },
  quantity_per_bag: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  is_optional: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  notes: { type: DataTypes.TEXT, allowNull: true },
}, {
  tableName: 'bigbag_model_parts',
  timestamps: true,
  underscored: true,
});
