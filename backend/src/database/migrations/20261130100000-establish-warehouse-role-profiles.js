'use strict';

const permissions = [
  { code: 'warehouse.read', name: 'Consultar inventario de Almacén', module: 'Almacén', description: 'Consultar existencias, lotes e inventario del área de Almacén.' },
  { code: 'warehouse.dispose', name: 'Dar de baja material', module: 'Almacén', description: 'Resolver la baja autorizada de material por merma o scrap.' },
  { code: 'warehouse.waste', name: 'Consultar bajas de material', module: 'Almacén', description: 'Consultar solicitudes de baja por merma o scrap.' },
  { code: 'warehouse.waste.request', name: 'Solicitar baja de material', module: 'Almacén', description: 'Solicitar baja de material por merma o scrap.' },
  { code: 'inventory.receive', name: 'Recibir material', module: 'Almacén', description: 'Registrar la recepción autorizada de materiales.' },
];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(
        `DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM areas WHERE id = 1) THEN
            RAISE EXCEPTION 'No existe el área de Almacén esperada (id=1); no se modificó la configuración de roles.';
          END IF;
          IF EXISTS (SELECT 1 FROM roles WHERE code = 'SUP_ALM' AND area_id IS DISTINCT FROM 1 AND deleted_at IS NULL) THEN
            RAISE EXCEPTION 'SUP_ALM ya existe con un área distinta a Almacén; requiere revisión manual.';
          END IF;
          IF EXISTS (SELECT 1 FROM roles WHERE code IN ('ADMIN_ALM', 'ADMIN_ALMACEN', 'WAREHOUSEMAN') AND area_id IS NOT NULL AND area_id <> 1 AND deleted_at IS NULL) THEN
            RAISE EXCEPTION 'Un rol existente de Almacén tiene un área distinta a id=1; requiere revisión manual.';
          END IF;
        END $$;`,
        { transaction }
      );

      for (const permission of permissions) {
        await queryInterface.sequelize.query(
          `INSERT INTO permissions (code, name, module, description, created_at, updated_at)
           VALUES (:code, :name, :module, :description, NOW(), NOW())
           ON CONFLICT (code) DO NOTHING;`,
          { replacements: permission, transaction }
        );
      }

      await queryInterface.sequelize.query(
        `UPDATE roles SET area_id = 1, level = 50, updated_at = NOW()
         WHERE code IN ('ADMIN_ALM', 'ADMIN_ALMACEN') AND area_id IS NULL AND deleted_at IS NULL;
         UPDATE roles SET area_id = 1, level = 10, updated_at = NOW()
         WHERE code = 'WAREHOUSEMAN' AND area_id IS NULL AND deleted_at IS NULL;
         INSERT INTO roles (name, code, description, is_system, is_active, area_id, subarea_id, level, created_at, updated_at)
         SELECT 'Supervisor de Almacén', 'SUP_ALM', 'Supervisor operativo de Almacén', true, true, 1, NULL, 20, NOW(), NOW()
         WHERE NOT EXISTS (SELECT 1 FROM roles WHERE code = 'SUP_ALM' AND deleted_at IS NULL);`,
        { transaction }
      );

      await queryInterface.sequelize.query(
        `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT r.id, p.id, NOW(), NOW()
         FROM roles r
         JOIN permissions p ON p.code IN (
           'inventory.view', 'warehouse.read', 'warehouse.consume', 'warehouse.waste',
           'warehouse.waste.request', 'warehouse.dispose', 'users.read', 'users.create', 'users.update'
         )
         WHERE r.code = 'SUP_ALM' AND r.area_id = 1 AND r.deleted_at IS NULL
         ON CONFLICT DO NOTHING;

         INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT r.id, p.id, NOW(), NOW()
         FROM roles r
         JOIN permissions p ON p.code IN ('inventory.view', 'warehouse.read', 'warehouse.consume')
         WHERE r.code = 'WAREHOUSEMAN' AND r.area_id = 1 AND r.deleted_at IS NULL
         ON CONFLICT DO NOTHING;

         DELETE FROM role_permissions rp
         USING roles r, permissions p
         WHERE rp.role_id = r.id AND rp.permission_id = p.id
           AND r.code = 'WAREHOUSEMAN' AND p.code IN ('warehouse.dispose', 'warehouse.waste', 'warehouse.waste.request');

         INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT r.id, p.id, NOW(), NOW()
         FROM roles r
         JOIN permissions p ON p.code IN (
           'inventory.view', 'warehouse.read', 'warehouse.consume', 'warehouse.dispose',
           'warehouse.waste', 'warehouse.waste.request', 'inventory.receive', 'lotes.view',
           'lotes.detail', 'materials.read', 'materials.create', 'materials.update', 'materials.delete',
           'qr.create', 'qr.read', 'warehouse.dashboard.view', 'warehouse.reports.view',
           'users.read', 'users.create', 'users.update'
         )
         WHERE r.code IN ('ADMIN_ALM', 'ADMIN_ALMACEN') AND r.area_id = 1 AND r.deleted_at IS NULL
         ON CONFLICT DO NOTHING;`,
        { transaction }
      );
    });
  },

  // Role permissions may have been assigned to users after migration. Preserve them on rollback.
  async down() {},
};
