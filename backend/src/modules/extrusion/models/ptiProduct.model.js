module.exports = (sequelize, DataTypes) => {
  const PtiProduct = sequelize.define(
    'PtiProduct',
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      code: {
        type: DataTypes.STRING(60),
        allowNull: false,
        unique: true,
        comment: 'Código o SKU único del carrete/PTI',
      },
      name: {
        type: DataTypes.STRING(150),
        allowNull: false,
        comment: 'Nombre comercial / operativo del producto saliente (carrete)',
      },
      specifications: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'Ficha técnica: calibre, denier, micras, resistencia, color, etc.',
      },
      extrusion_machine_number: { type: DataTypes.INTEGER, allowNull: true },
      extrusion_machine_id: { type: DataTypes.INTEGER, allowNull: true },
      telares_subarea_code: { type: DataTypes.STRING(30), allowNull: true },
      tape_type: { type: DataTypes.STRING(80), allowNull: true },
      color: { type: DataTypes.STRING(240), allowNull: true },
      denier: { type: DataTypes.INTEGER, allowNull: true },
      tape_count: { type: DataTypes.INTEGER, allowNull: true },
      tape_count_tolerance: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 10 },
      tape_width_mm: { type: DataTypes.DECIMAL(8, 2), allowNull: true },
      transformed_cost_index: {
        type: DataTypes.DECIMAL(8, 4), allowNull: false, defaultValue: 1,
        comment: 'Factor applied to the transformed mixture cost per kg when valuing this PTI.',
      },
      unit_weight_kg: {
        type: DataTypes.DECIMAL(10, 3),
        allowNull: true,
        defaultValue: null,
        comment: 'Peso unitario estándar por bobina/carrete en kg para cálculo de báscula',
      },
      empty_spool_weight_kg: {
        type: DataTypes.DECIMAL(10, 3),
        allowNull: true,
        defaultValue: null,
        comment: 'Peso promedio del carrete vacío en kg; no se presupone un valor.',
      },
      unit_weight_includes_spool_tare: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
        defaultValue: null,
        comment: 'Indica si unit_weight_kg incluye el peso del carrete vacío.',
      },
      net_unit_weight_kg: {
        type: DataTypes.VIRTUAL,
        get() {
          const average = Number(this.getDataValue('unit_weight_kg'));
          const includesTare = this.getDataValue('unit_weight_includes_spool_tare');
          const spoolTare = Number(this.getDataValue('empty_spool_weight_kg'));
          if (!Number.isFinite(average) || average <= 0 || typeof includesTare !== 'boolean') return null;
          if (includesTare && (!Number.isFinite(spoolTare) || spoolTare <= 0)) return null;
          const net = includesTare ? average - spoolTare : average;
          return Number.isFinite(net) && net > 0 ? Number(net.toFixed(3)) : null;
        },
      },
      unit_price: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00,
        comment: 'Precio unitario de venta/costo por bobina PTI',
      },
      formula_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: 'Fórmula de extrusión de la cual se deriva este producto PTI',
      },
      material_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: 'Referencia a catálogo de materiales (opcional)',
      },
      is_active: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment: 'Estado activo/inactivo',
      },
    },
    {
      tableName: 'pti_products',
      timestamps: true,
      underscored: true,
    }
  );

  return PtiProduct;
};
