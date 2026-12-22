'use strict';

const ROLE_CODE = 'SUPERVISOR_EXTRUSION';
const AREA_CODE = 'EXTRUSION';
const PERMISSION_CODES = Object.freeze([
  'charts.read',
  'dashboard.read',
  'extrusion.formulas.manage',
  'extrusion.formulas.view',
  'extrusion.orders.create',
  'extrusion.orders.view',
  'extrusion.runs.manage',
  'extrusion.view',
  'extrusion.wip.manage',
  'extrusion.wip.view',
  'inventory.view',
  'operations.area.read',
  'operations.area.write',
  'qr.events.read',
  'qr.history.read',
  'qr.read',
  'scrap.create',
  'scrap.view',
  'warehouse.orders.create',
]);
const LEGACY_NON_PROFILE_PERMISSION_CODES = Object.freeze([
  'formulas.read',
  'qr.create',
  'qr.generate',
]);

async function lockSupervisorRole(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT role.id, role.is_active, role.deleted_at, role.subarea_id, area.code AS area_code
      FROM public.roles AS role
      JOIN public.areas AS area ON area.id = role.area_id
     WHERE role.code = :roleCode
     FOR UPDATE OF role
  `, { replacements: { roleCode: ROLE_CODE }, transaction });

  if (rows.length !== 1 || !rows[0].is_active || rows[0].deleted_at
      || rows[0].subarea_id != null || rows[0].area_code !== AREA_CODE) {
    throw new Error('SUPERVISOR_EXTRUSION no es un rol activo y único del área EXTRUSION; no se modificaron permisos.');
  }

  return rows[0];
}

async function assertPermissionCatalog(queryInterface, transaction) {
  const [rows] = await queryInterface.sequelize.query(`
    SELECT code
      FROM public.permissions
     WHERE code IN (:permissionCodes)
     FOR SHARE
  `, {
    replacements: { permissionCodes: PERMISSION_CODES },
    transaction,
  });

  const existingCodes = new Set(rows.map(({ code }) => code));
  const missingCodes = PERMISSION_CODES.filter((code) => !existingCodes.has(code));
  if (missingCodes.length) {
    throw new Error(`Faltan permisos versionados para SUPERVISOR_EXTRUSION: ${missingCodes.join(', ')}.`);
  }
}

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const role = await lockSupervisorRole(queryInterface, transaction);
      await assertPermissionCatalog(queryInterface, transaction);

      await queryInterface.sequelize.query(`
        INSERT INTO public.role_permissions (role_id, permission_id, created_at, updated_at)
        SELECT :roleId, permission.id, NOW(), NOW()
          FROM public.permissions AS permission
         WHERE permission.code IN (:permissionCodes)
           AND NOT EXISTS (
             SELECT 1
               FROM public.role_permissions AS assignment
              WHERE assignment.role_id = :roleId
                AND assignment.permission_id = permission.id
           )
        ON CONFLICT ON CONSTRAINT unique_role_permission DO NOTHING
      `, {
        replacements: { roleId: role.id, permissionCodes: PERMISSION_CODES },
        transaction,
      });

    });
  },

  async down() {
    // Access grants are retained to avoid restoring permissions removed by policy.
  },

  __test: { AREA_CODE, ROLE_CODE, PERMISSION_CODES, LEGACY_NON_PROFILE_PERMISSION_CODES },
};
