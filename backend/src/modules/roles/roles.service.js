const { Op } = require('sequelize');

const { Role, Permission, User, Area, sequelize } = require('../../database/models');
const {
  SUPERADMIN_ROLE_CODE,
  isSuperadmin,
  isAdmin,
  throwHttpError,
} = require('../../shared/security/accessRules');
const AuthorizationService = require('../../shared/security/authorization.service');
const {
  canCreateAnyRole,
  canCreateRoleFromTemplate,
  canAssignPermissionToArea,
  getAreaRoleOptions,
  getRoleAreaId,
} = require('./roleCreationPolicy');

const roleInclude = [
  {
    model: Permission,
    as: 'permissions',
    through: {
      attributes: [],
    },
  },
];

const buildRoleResponse = (role) => {
  if (!role) return null;

  const plainRole = role.get ? role.get({ plain: true }) : role;

  return {
    id: plainRole.id,
    name: plainRole.name,
    code: plainRole.code,
    description: plainRole.description,
    is_system: plainRole.is_system,
    is_active: plainRole.is_active,
    area_id: getRoleAreaId(plainRole),
    subarea_id: plainRole.subarea_id ?? null,
    level: plainRole.level,
    created_at: plainRole.created_at,
    updated_at: plainRole.updated_at,
    permissions:
      plainRole.permissions?.map((permission) => ({
        id: permission.id,
        name: permission.name,
        code: permission.code,
        module: permission.module,
        description: permission.description,
      })) || [],
  };
};

const getRoleWhereForActor = (currentUser) => {
  if (isSuperadmin(currentUser)) return {};

  const role = currentUser.role;
  const where = {
    code: {
      [Op.ne]: SUPERADMIN_ROLE_CODE,
    },
    level: {
      [Op.lt]: role.level,
    },
  };

  const isGlobal = isAdmin(currentUser) || (role.area_id === null && role.subarea_id === null);
  if (!isGlobal) {
    where.area_id = role.area_id;
    if (role.subarea_id !== null) {
      where.subarea_id = role.subarea_id;
    }
  }

  return where;
};

const findVisibleRoleById = async (roleId, currentUser, transaction = null) => {
  return Role.findOne({
    where: {
      id: roleId,
      ...getRoleWhereForActor(currentUser),
    },
    include: roleInclude,
    transaction,
  });
};

const validateUniqueRoleCode = async (code, excludeRoleId = null, transaction = null) => {
  const where = {
    code,
  };

  if (excludeRoleId) {
    where.id = {
      [Op.ne]: excludeRoleId,
    };
  }

  const existingRole = await Role.findOne({
    where,
    transaction,
  });

  if (existingRole) {
    throwHttpError('El código del rol ya está registrado.', 400);
  }
};

const validatePermissionIds = async (permissionIds = [], transaction = null) => {
  if (!Array.isArray(permissionIds) || permissionIds.length === 0) {
    throwHttpError('Debes seleccionar al menos un permiso.', 400);
  }

  const permissions = await Permission.findAll({
    where: {
      id: permissionIds,
    },
    transaction,
  });

  if (permissions.length !== permissionIds.length) {
    throwHttpError('Uno o más permisos seleccionados no existen.', 400);
  }

  return permissions;
};

const assertRoleCanBeDeactivated = async (role, transaction = null) => {
  if (role.is_system) {
    throwHttpError('Los roles base del sistema no se pueden desactivar.', 400);
  }

  const activeUsersWithRole = await User.count({
    where: {
      role_id: role.id,
      is_active: true,
    },
    transaction,
  });

  if (activeUsersWithRole > 0) {
    throwHttpError('No puedes desactivar un rol con usuarios activos asignados.', 400);
  }
};

const getRolesWhereForActor = (currentUser) => {
  const where = getRoleWhereForActor(currentUser);
  const areaOptions = getAreaRoleOptions(currentUser?.role?.code);
  if (areaOptions) {
    const areaId = currentUser?.role?.area_id ?? areaOptions.areaId;
    delete where.area_id;
    // Legacy role levels are inconsistent across areas (some supervisor roles
    // have a larger numeric level than their area administrator). The area
    // selector must be scoped by area, then user assignment is enforced by the
    // operational-role allowlist in AuthorizationService.
    delete where.level;
    where.code = { [Op.in]: areaOptions.roles };
    where[Op.and] = [
      ...(where[Op.and] || []),
      {
        [Op.or]: [
          { area_id: areaId },
          { area_id: null },
        ],
      },
    ];
  }
  return where;
};

const getRoles = async (currentUser) => {
  const where = getRolesWhereForActor(currentUser);
  const roles = await Role.findAll({
    where,
    include: roleInclude,
    order: [['id', 'ASC']],
  });

  return roles.map(buildRoleResponse);
};

const assertPermissionsBelongToArea = (permissions, areaId, areas) => {
  if (permissions.some((permission) => !canAssignPermissionToArea(permission, areaId, areas))) {
    throwHttpError('Selecciona permisos del área elegida o permisos comunes con alcance de área.', 403);
  }
};

const getRoleById = async (roleId, currentUser) => {
  const role = await findVisibleRoleById(roleId, currentUser);

  if (!role) {
    throwHttpError('Rol no encontrado.', 404);
  }

  return buildRoleResponse(role);
};

const createRole = async (payload, currentUser) => {
  return sequelize.transaction(async (transaction) => {
    if (!canCreateAnyRole(currentUser?.role)) {
      throwHttpError('Solo un administrador global o administrador de área puede crear roles.', 403);
    }

    const isScopedAreaAdmin = AuthorizationService.isAreaAdminRole(currentUser?.role);
    const hasAreaId = payload.area_id !== undefined && payload.area_id !== null && payload.area_id !== '';
    const areaId = hasAreaId ? Number(payload.area_id) : null;
    const hasTemplate = payload.template_role_id !== undefined && payload.template_role_id !== null && payload.template_role_id !== '';

    let templateRole = null;
    if (hasTemplate) {
      templateRole = await Role.findByPk(payload.template_role_id, {
        include: roleInclude,
        transaction,
      });
    }

    if (isScopedAreaAdmin) {
      if (!areaId || !templateRole || !canCreateRoleFromTemplate(currentUser?.role, templateRole, areaId)) {
        throwHttpError('El perfil seleccionado no pertenece a un área que puedas administrar.', 403);
      }
    } else if (hasTemplate && (!templateRole || (areaId && !canCreateRoleFromTemplate(currentUser?.role, templateRole, areaId)))) {
      throwHttpError('El perfil base seleccionado no es válido para el área elegida.', 400);
    }

    const normalizedCode = payload.code.trim().toUpperCase();

    if (normalizedCode === SUPERADMIN_ROLE_CODE) {
      throwHttpError('No se puede crear otro rol Superadmin.', 400);
    }

    await validateUniqueRoleCode(normalizedCode, null, transaction);

    const permissions = await validatePermissionIds(payload.permission_ids, transaction);
    if (isScopedAreaAdmin) {
      const areas = await Area.findAll({ attributes: ['id', 'code', 'name'], transaction });
      assertPermissionsBelongToArea(permissions, areaId, areas);
    }

    const actorLevel = Number(currentUser?.role?.level || 100);
    const resolvedLevel = templateRole
      ? templateRole.level
      : Math.min(Number(payload.level) || 50, Math.max(1, actorLevel - 1));

    const role = await Role.create(
      {
        name: payload.name,
        code: normalizedCode,
        description: payload.description || null,
        is_system: false,
        is_active: payload.is_active ?? true,
        area_id: areaId,
        subarea_id: templateRole ? templateRole.subarea_id : null,
        level: resolvedLevel,
      },
      {
        transaction,
      }
    );

    await role.setPermissions(permissions, {
      transaction,
    });

    const createdRole = await findVisibleRoleById(role.id, currentUser, transaction);

    return buildRoleResponse(createdRole);
  });
};

const updateRole = async (roleId, payload, currentUser) => {
  const isScopedAreaAdmin = AuthorizationService.isAreaAdminRole(currentUser?.role);
  const isGlobalAdmin = isSuperadmin(currentUser) || isAdmin(currentUser);
  if (!isGlobalAdmin && !isScopedAreaAdmin) {
    throwHttpError('No tienes permisos para administrar roles.', 403);
  }

  return sequelize.transaction(async (transaction) => {
    const role = await findVisibleRoleById(roleId, currentUser, transaction);

    if (!role) {
      throwHttpError('Rol no encontrado.', 404);
    }

    if (role.code === SUPERADMIN_ROLE_CODE) {
      throwHttpError('El rol Superadmin no se puede modificar desde este módulo.', 400);
    }

    if (isScopedAreaAdmin && !AuthorizationService.canManageUser(currentUser.role, role)) {
      throwHttpError('Solo puedes editar roles de menor nivel dentro de tu área.', 403);
    }

    const updateData = {
      name: payload.name ?? role.name,
      description: payload.description ?? role.description,
      is_active: payload.is_active ?? role.is_active,
    };

    await role.update(updateData, {
      transaction,
    });

    if (payload.permission_ids) {
      const permissions = await validatePermissionIds(payload.permission_ids, transaction);
      if (isScopedAreaAdmin) {
        const areas = await Area.findAll({ attributes: ['id', 'code', 'name'], transaction });
        assertPermissionsBelongToArea(permissions, role.area_id, areas);
      }

      await role.setPermissions(permissions, {
        transaction,
      });
    }

    const updatedRole = await findVisibleRoleById(role.id, currentUser, transaction);

    return buildRoleResponse(updatedRole);
  });
};

const deleteRole = async (roleId, currentUser) => {
  if (!isSuperadmin(currentUser) && !isAdmin(currentUser)) {
    throwHttpError('No tienes permisos para administrar roles.', 403);
  }

  return sequelize.transaction(async (transaction) => {
    const role = await findVisibleRoleById(roleId, currentUser, transaction);

    if (!role) {
      throwHttpError('Rol no encontrado.', 404);
    }

    if (role.code === SUPERADMIN_ROLE_CODE) {
      throwHttpError('El rol Superadmin no se puede desactivar.', 400);
    }

    await assertRoleCanBeDeactivated(role, transaction);

    await role.update(
      {
        is_active: false,
      },
      {
        transaction,
      }
    );

    const updatedRole = await findVisibleRoleById(role.id, currentUser, transaction);

    return buildRoleResponse(updatedRole);
  });
};

module.exports = {
  getRoles,
  getRolesWhereForActor,
  getAreaRoleOptions,
  canCreateRoleFromTemplate,
  getRoleById,
  createRole,
  updateRole,
  deleteRole,
};
