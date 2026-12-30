'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('cut_part_specs', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
      code: { type: Sequelize.STRING(60), allowNull: false, unique: true },
      name: { type: Sequelize.STRING(180), allowNull: false },
      part_category: { type: Sequelize.STRING(40), allowNull: false, defaultValue: 'OTRO' },
      is_universal: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      required_material_route: { type: Sequelize.STRING(30), allowNull: false, defaultValue: 'CUALQUIERA' },
      width_cm: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      length_cm: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      tolerance_cm: { type: Sequelize.DECIMAL(6, 2), allowNull: true },
      default_bundle_size: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 50 },
      destination_area_code: { type: Sequelize.STRING(40), allowNull: false, defaultValue: 'CONFECCION' },
      optional_materials: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
      notes: { type: Sequelize.TEXT, allowNull: true },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      created_by: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'id' } },
      updated_by: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'id' } },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
    });

    await queryInterface.createTable('bigbag_models', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
      code: { type: Sequelize.STRING(60), allowNull: false, unique: true },
      name: { type: Sequelize.STRING(180), allowNull: false },
      capacity_kg: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      dimensions_label: { type: Sequelize.STRING(100), allowNull: true },
      customer_name: { type: Sequelize.STRING(160), allowNull: true },
      notes: { type: Sequelize.TEXT, allowNull: true },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      created_by: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'id' } },
      updated_by: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'users', key: 'id' } },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
    });

    await queryInterface.createTable('bigbag_model_parts', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
      bigbag_model_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'bigbag_models', key: 'id' },
        onDelete: 'CASCADE',
      },
      cut_part_spec_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'cut_part_specs', key: 'id' },
        onDelete: 'RESTRICT',
      },
      quantity_per_bag: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
      is_optional: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      notes: { type: Sequelize.TEXT, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
    });

    await queryInterface.addIndex('bigbag_model_parts', ['bigbag_model_id', 'cut_part_spec_id'], {
      unique: true,
      name: 'uq_bigbag_model_parts_model_part',
    });

    await queryInterface.createTable('corte_bundles', {
      id: { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true },
      bundle_code: { type: Sequelize.STRING(60), allowNull: false, unique: true },
      qr_code: { type: Sequelize.STRING(100), allowNull: false, unique: true },
      virgin_qr_code_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        unique: true,
        references: { model: 'qr_codes', key: 'id' },
      },
      cut_part_spec_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'cut_part_specs', key: 'id' },
      },
      bigbag_model_id: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: { model: 'bigbag_models', key: 'id' },
      },
      source_roll_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'viajero_rolls', key: 'id' },
      },
      pieces_count: { type: Sequelize.INTEGER, allowNull: false },
      meters_consumed: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
      weight_kg: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      scrap_weight_kg: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      roll_remnant_meters: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      status: { type: Sequelize.STRING(30), allowNull: false, defaultValue: 'DISPONIBLE' },
      shift_number: { type: Sequelize.INTEGER, allowNull: true },
      operator_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'users', key: 'id' } },
      notes: { type: Sequelize.TEXT, allowNull: true },
      metadata: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
    });

    await queryInterface.addIndex('corte_bundles', ['source_roll_id']);
    await queryInterface.addIndex('corte_bundles', ['cut_part_spec_id', 'status']);
    await queryInterface.addIndex('corte_bundles', ['bigbag_model_id']);
  },

  async down(queryInterface) {
    await queryInterface.dropTable('corte_bundles');
    await queryInterface.dropTable('bigbag_model_parts');
    await queryInterface.dropTable('bigbag_models');
    await queryInterface.dropTable('cut_part_specs');
  },
};
