'use strict';

const REQUIRED_PERMISSIONS = [
  { code: 'users.read', name: 'Ver usuarios', description: 'Permite consultar usuarios dentro del área autorizada.' },
  { code: 'users.create', name: 'Crear usuarios', description: 'Permite crear usuarios dentro del área autorizada.' },
  { code: 'users.update', name: 'Editar usuarios', description: 'Permite actualizar y desactivar usuarios dentro del área autorizada.' },
];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const [areas] = await queryInterface.sequelize.query(
        "SELECT id FROM areas WHERE code = 'EXTRUSION' AND is_active = true FOR SHARE",
        { transaction }
      );
      if (areas.length !== 1) throw new Error('Se requiere exactamente un área EXTRUSION activa para inicializar ADMIN_EXT.');

      for (const permission of REQUIRED_PERMISSIONS) {
        await queryInterface.sequelize.query(
          `INSERT INTO permissions (name, code, module, description, created_at, updated_at)
           VALUES (:name, :code, 'users', :description, NOW(), NOW())
           ON CONFLICT (code) DO NOTHING`,
          { replacements: permission, transaction }
        );
      }

      const [roles] = await queryInterface.sequelize.query(
        "SELECT id, area_id, subarea_id, level, is_active, deleted_at FROM roles WHERE code = 'ADMIN_EXT' FOR UPDATE",
        { transaction }
      );
      if (roles.length > 1) throw new Error('ADMIN_EXT está duplicado; no se modificaron roles ni permisos.');

      let role = roles[0];
      if (role && (Number(role.area_id) !== Number(areas[0].id) || role.subarea_id != null || Number(role.level) !== 50 || !role.is_active || role.deleted_at != null)) {
        throw new Error('ADMIN_EXT existe con un área, nivel o estado incompatible; requiere conciliación y no fue modificado.');
      }
      if (!role) {
        const [created] = await queryInterface.sequelize.query(
          `INSERT INTO roles (name, code, description, is_system, is_active, area_id, subarea_id, level, created_at, updated_at)
           VALUES ('Administrador de Extrusión', 'ADMIN_EXT', 'Administrador limitado al área EXTRUSION.', true, true, :areaId, NULL, 50, NOW(), NOW())
           RETURNING id, area_id, subarea_id, level, is_active, deleted_at`,
          { replacements: { areaId: areas[0].id }, transaction }
        );
        role = created[0];
      }

      const [permissions] = await queryInterface.sequelize.query(
        `SELECT id, code FROM permissions WHERE code IN (:codes)`,
        { replacements: { codes: REQUIRED_PERMISSIONS.map(({ code }) => code) }, transaction }
      );
      const permissionIds = new Map(permissions.map(({ id, code }) => [code, id]));
      const missingPermissions = REQUIRED_PERMISSIONS.filter(({ code }) => !permissionIds.has(code)).map(({ code }) => code);
      if (missingPermissions.length) throw new Error(`No se pudieron resolver los permisos de ADMIN_EXT: ${missingPermissions.join(', ')}.`);

      await queryInterface.sequelize.query(
        `INSERT INTO role_permissions (role_id, permission_id, created_at, updated_at)
         SELECT :roleId, p.id, NOW(), NOW()
         FROM permissions p
         WHERE p.code IN (:codes)
         ON CONFLICT DO NOTHING`,
        { replacements: { roleId: role.id, codes: REQUIRED_PERMISSIONS.map(({ code }) => code) }, transaction }
      );

      const [effective] = await queryInterface.sequelize.query(
        `SELECT p.code FROM role_permissions rp
         JOIN permissions p ON p.id = rp.permission_id
         WHERE rp.role_id = :roleId AND p.code IN (:codes)`,
        { replacements: { roleId: role.id, codes: REQUIRED_PERMISSIONS.map(({ code }) => code) }, transaction }
      );
      if (new Set(effective.map(({ code }) => code)).size !== REQUIRED_PERMISSIONS.length) {
        throw new Error('Los permisos efectivos mínimos de ADMIN_EXT no quedaron completos.');
      }
    });
  },

  async down() {},
};
