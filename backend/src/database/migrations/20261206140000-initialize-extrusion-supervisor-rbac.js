'use strict';

const AREA_CODE = 'EXTRUSION';
const ROLE_CODE = 'SUPERVISOR_EXTRUSION';
const PERMISSION_CODES = Object.freeze([
  'inventory.view',
  'extrusion.view',
  'extrusion.formulas.view',
  'extrusion.formulas.manage',
  'extrusion.orders.view',
  'extrusion.orders.create',
  'extrusion.wip.view',
  'extrusion.wip.manage',
  'extrusion.runs.manage',
]);

async function findArea(queryInterface, transaction) {
  const [areas] = await queryInterface.sequelize.query(`
    SELECT id
      FROM public.areas
     WHERE code = :areaCode
       AND is_active = true
     FOR SHARE
  `, { replacements: { areaCode: AREA_CODE }, transaction });

  if (areas.length !== 1) {
    throw new Error('No se encontró exactamente un área activa EXTRUSION; no se inicializó el RBAC del supervisor.');
  }

  return areas[0];
}

async function findOrCreateRole(queryInterface, area, transaction) {
  const [roles] = await queryInterface.sequelize.query(`
    SELECT id, is_active, area_id, subarea_id, deleted_at
      FROM public.roles
     WHERE code = :roleCode
     FOR UPDATE
  `, { replacements: { roleCode: ROLE_CODE }, transaction });

  if (roles.length > 1) {
    throw new Error('SUPERVISOR_EXTRUSION aparece más de una vez; se requiere conciliación manual.');
  }

  if (roles.length === 1) {
    const role = roles[0];
    if (role.deleted_at || !role.is_active || Number(role.area_id) !== Number(area.id) || role.subarea_id != null) {
      throw new Error('SUPERVISOR_EXTRUSION existe inactivo, eliminado o fuera del área EXTRUSION; no se modificó.');
    }
    return role;
  }

  const [createdRoles] = await queryInterface.sequelize.query(`
    INSERT INTO public.roles
      (name, code, description, is_system, is_active, area_id, subarea_id, level, created_at, updated_at)
    VALUES
      (:name, :roleCode, :description, true, true, :areaId, NULL, 20, NOW(), NOW())
    RETURNING id, is_active, area_id, subarea_id, deleted_at
  `, {
    replacements: {
      name: 'Supervisor de Extrusión',
      roleCode: ROLE_CODE,
      description: 'Supervisor operativo y administrativo del área de Extrusión',
      areaId: area.id,
    },
    transaction,
  });

  if (createdRoles.length !== 1) {
    throw new Error('No se pudo crear el perfil existente SUPERVISOR_EXTRUSION.');
  }
  return createdRoles[0];
}

async function ensurePermissionCatalog(queryInterface, transaction) {
  const [permissions] = await queryInterface.sequelize.query(`
    SELECT code
      FROM public.permissions
     WHERE code IN (:permissionCodes)
     ORDER BY code
     FOR SHARE
  `, { replacements: { permissionCodes: PERMISSION_CODES }, transaction });

  const existingCodes = new Set(permissions.map(({ code }) => code));
  const missingCodes = PERMISSION_CODES.filter((code) => !existingCodes.has(code));
  if (missingCodes.length) {
    throw new Error(`Faltan permisos versionados para SUPERVISOR_EXTRUSION: ${missingCodes.join(', ')}.`);
  }
}

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const area = await findArea(queryInterface, transaction);
      const role = await findOrCreateRole(queryInterface, area, transaction);
      await ensurePermissionCatalog(queryInterface, transaction);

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
    // Retain role grants because users may already depend on this profile.
  },

  __test: { AREA_CODE, ROLE_CODE, PERMISSION_CODES },
};
