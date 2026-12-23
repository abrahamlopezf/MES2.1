'use strict';

const addIfMissing = async (queryInterface, table, column, definition) => {
  const columns = await queryInterface.describeTable(table);
  if (!columns[column]) await queryInterface.addColumn(table, column, definition);
};

module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = new Set((await queryInterface.showAllTables()).map((name) => String(name).toLowerCase()));
    for (const required of ['pti_products', 'pti_racks', 'loom_pti_wip_items', 'users']) {
      if (!tables.has(required)) throw new Error('Required table is missing: ' + required);
    }

    await addIfMissing(queryInterface, 'pti_products', 'empty_spool_weight_kg', {
      type: Sequelize.DECIMAL(10, 3), allowNull: true,
      comment: 'Peso promedio del carrete vacío; no se presupone ni se rellena automáticamente.',
    });
    await addIfMissing(queryInterface, 'pti_products', 'unit_weight_includes_spool_tare', {
      type: Sequelize.BOOLEAN, allowNull: true,
      comment: 'Indica si unit_weight_kg incluye el peso del carrete vacío.',
    });

    await addIfMissing(queryInterface, 'pti_racks', 'weighed_gross_weight_kg', {
      type: Sequelize.DECIMAL(12, 3), allowNull: true,
      comment: 'Último peso bruto leído en báscula para la cantidad física registrada al momento del pesaje.',
    });
    await addIfMissing(queryInterface, 'pti_racks', 'weighed_material_net_weight_kg', {
      type: Sequelize.DECIMAL(12, 3), allowNull: true,
      comment: 'Peso neto del material al último pesaje, descontando tara del rack y carretes vacíos.',
    });
    await addIfMissing(queryInterface, 'pti_racks', 'weighed_quantity_spools', {
      type: Sequelize.DECIMAL(12, 3), allowNull: true,
      comment: 'Cantidad física del rack correspondiente al último pesaje.',
    });
    await addIfMissing(queryInterface, 'pti_racks', 'weighed_at', { type: Sequelize.DATE, allowNull: true });
    await addIfMissing(queryInterface, 'pti_racks', 'weighed_by', {
      type: Sequelize.INTEGER, allowNull: true,
      references: { model: 'users', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL',
    });

    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'location_type', {
      type: Sequelize.STRING(10), allowNull: false, defaultValue: 'LOOM',
      comment: 'LOOM: WIP en fileta; FLOOR: WIP de piso bajo custodia de Telares.',
    });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'source_wip_item_id', {
      type: Sequelize.INTEGER, allowNull: true,
      references: { model: 'loom_pti_wip_items', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL',
      comment: 'WIP padre del traslado interno; no vuelve a descontar el rack de origen.',
    });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'catalog_unit_weight_kg_snapshot', { type: Sequelize.DECIMAL(10, 3), allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'empty_spool_weight_kg_snapshot', { type: Sequelize.DECIMAL(10, 3), allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'unit_weight_includes_spool_tare_snapshot', { type: Sequelize.BOOLEAN, allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'source_weighed_gross_weight_kg_snapshot', { type: Sequelize.DECIMAL(12, 3), allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'source_weighed_material_net_weight_kg_snapshot', { type: Sequelize.DECIMAL(12, 3), allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'source_weighed_quantity_spools_snapshot', { type: Sequelize.DECIMAL(12, 3), allowNull: true });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'weight_variance_kg_snapshot', {
      type: Sequelize.DECIMAL(12, 3), allowNull: true,
      comment: 'Diferencia observada entre pesaje y estándar; informativa, nunca ajusta inventario automáticamente.',
    });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'weight_source', {
      type: Sequelize.STRING(32), allowNull: true,
      comment: 'Origen del peso por carrete utilizado para este movimiento.',
    });
    await addIfMissing(queryInterface, 'loom_pti_wip_items', 'source_weighed_at_snapshot', { type: Sequelize.DATE, allowNull: true });

    const wipColumns = await queryInterface.describeTable('loom_pti_wip_items');
    if (wipColumns.loom_id.allowNull === false) {
      await queryInterface.changeColumn('loom_pti_wip_items', 'loom_id', {
        type: Sequelize.INTEGER, allowNull: true,
        references: { model: 'looms', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'RESTRICT',
      });
    }

    await queryInterface.sequelize.query(
      'DO $$ BEGIN ' +
      'IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ' +
      quoteLiteral('ck_loom_pti_wip_location_scope') +
      ' AND conrelid = ' + quoteLiteral('public.loom_pti_wip_items') + '::regclass) THEN ' +
      'ALTER TABLE public.loom_pti_wip_items ADD CONSTRAINT ck_loom_pti_wip_location_scope ' +
      'CHECK ((location_type = ' + quoteLiteral('LOOM') + ' AND loom_id IS NOT NULL) OR ' +
      '(location_type = ' + quoteLiteral('FLOOR') + ' AND loom_id IS NULL)); END IF; END $$; ' +
      'CREATE INDEX IF NOT EXISTS idx_loom_pti_wip_floor_stock ON public.loom_pti_wip_items ' +
      '(location_type, destination_subarea_id, pti_product_id, quantity_remaining_spools) ' +
      'WHERE location_type = ' + quoteLiteral('FLOOR') + ' AND loom_id IS NULL;'
    );
  },

  async down(queryInterface, Sequelize) {
    const [rows] = await queryInterface.sequelize.query(
      'SELECT EXISTS (SELECT 1 FROM public.pti_racks WHERE weighed_at IS NOT NULL) AS has_weighings, ' +
      'EXISTS (SELECT 1 FROM public.loom_pti_wip_items WHERE location_type = ' + quoteLiteral('FLOOR') +
      ' OR source_wip_item_id IS NOT NULL OR source_weighed_gross_weight_kg_snapshot IS NOT NULL) AS has_floor_or_weight_history'
    );
    if (rows?.[0]?.has_weighings || rows?.[0]?.has_floor_or_weight_history) {
      throw new Error('Safe rollback refused: rack weighing or Telares floor-WIP history exists. Restore the authorized QA backup or use a forward corrective migration.');
    }

    await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_loom_pti_wip_floor_stock;');
    await queryInterface.sequelize.query('ALTER TABLE public.loom_pti_wip_items DROP CONSTRAINT IF EXISTS ck_loom_pti_wip_location_scope;');
    const wipColumns = await queryInterface.describeTable('loom_pti_wip_items');
    for (const column of [
      'source_weighed_at_snapshot', 'weight_source', 'weight_variance_kg_snapshot',
      'source_weighed_quantity_spools_snapshot', 'source_weighed_material_net_weight_kg_snapshot',
      'source_weighed_gross_weight_kg_snapshot', 'unit_weight_includes_spool_tare_snapshot',
      'empty_spool_weight_kg_snapshot', 'catalog_unit_weight_kg_snapshot', 'source_wip_item_id', 'location_type',
    ]) {
      if (wipColumns[column]) await queryInterface.removeColumn('loom_pti_wip_items', column);
    }
    const currentWipColumns = await queryInterface.describeTable('loom_pti_wip_items');
    if (currentWipColumns.loom_id.allowNull) {
      await queryInterface.changeColumn('loom_pti_wip_items', 'loom_id', {
        type: Sequelize.INTEGER, allowNull: false,
        references: { model: 'looms', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'RESTRICT',
      });
    }
    const rackColumns = await queryInterface.describeTable('pti_racks');
    for (const column of ['weighed_by', 'weighed_at', 'weighed_quantity_spools', 'weighed_material_net_weight_kg', 'weighed_gross_weight_kg']) {
      if (rackColumns[column]) await queryInterface.removeColumn('pti_racks', column);
    }
    const productColumns = await queryInterface.describeTable('pti_products');
    if (productColumns.unit_weight_includes_spool_tare) await queryInterface.removeColumn('pti_products', 'unit_weight_includes_spool_tare');
    if (productColumns.empty_spool_weight_kg) await queryInterface.removeColumn('pti_products', 'empty_spool_weight_kg');
  },
};

function quoteLiteral(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}