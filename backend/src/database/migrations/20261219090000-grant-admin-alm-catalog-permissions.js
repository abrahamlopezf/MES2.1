'use strict';

const CATALOG_PERMISSION_CODES = Object.freeze([
  'materials.create',
  'materials.update',
  'materials.delete',
]);

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(
        `DO $$
        DECLARE
          warehouse_area_id INTEGER;
          active_role_count INTEGER;
          permission_count INTEGER;
        BEGIN
          SELECT id INTO warehouse_area_id FROM areas WHERE code = 'ALMACEN' AND is_active = true;
          IF warehouse_area_id IS NULL THEN
            RAISE EXCEPTION 'No existe un área ALMACEN activa; no se concedieron permisos de catálogo.';
          END IF;

          SELECT COUNT(*) INTO active_role_count
            FROM roles
           WHERE code = 'ADMIN_ALM' AND area_id = warehouse_area_id
             AND deleted_at IS NULL AND is_active = true;
          IF active_role_count <> 1 THEN
            RAISE EXCEPTION 'Se esperaba exactamente un ADMIN_ALM activo en ALMACEN; requiere revisión.';
          END IF;

          SELECT COUNT(*) INTO permission_count
            FROM permissions WHERE code IN ('materials.create', 'materials.update', 'materials.delete');
          IF permission_count <> 3 THEN
            RAISE EXCEPTION 'Faltan permisos granulares materials.* requeridos; no se concedieron permisos.';
          END IF;

        END $$;`,
        { transaction },
      );

      await queryInterface.sequelize.query(
        `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT r.id, p.id, NOW(), NOW()
           FROM roles r
           JOIN areas a ON a.id = r.area_id AND a.code = 'ALMACEN' AND a.is_active = true
           CROSS JOIN permissions p
          WHERE r.code = 'ADMIN_ALM' AND r.deleted_at IS NULL AND r.is_active = true
            AND p.code IN ('materials.create', 'materials.update', 'materials.delete')
         ON CONFLICT DO NOTHING;`,
        { transaction },
      );

      const [rows] = await queryInterface.sequelize.query(
        `SELECT COUNT(*)::integer AS grant_count
           FROM role_permissions rp
           JOIN roles r ON r.id = rp.role_id
           JOIN permissions p ON p.id = rp.permission_id
           JOIN areas a ON a.id = r.area_id
          WHERE r.code = 'ADMIN_ALM' AND a.code = 'ALMACEN'
            AND r.deleted_at IS NULL AND p.code IN ('materials.create', 'materials.update', 'materials.delete');`,
        { transaction },
      );
      if (Number(rows?.[0]?.grant_count) !== CATALOG_PERMISSION_CODES.length) {
        throw new Error('No quedaron exactamente los tres permisos de catálogo previstos para ADMIN_ALM.');
      }
    });
  },

  // This migration adds only the three authorized grants. Its down is deliberately
  // non-destructive: a later access review may depend on them, and unrelated role
  // assignments must never be removed as a side effect of migration rollback.
  async down() {},
};

module.exports.CATALOG_PERMISSION_CODES = CATALOG_PERMISSION_CODES;
