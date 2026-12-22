const db = require('../../database/models');
const { isAdmin, getUserAreaId } = require('../../shared/security/accessRules');
const { getPermissionAreaIds, getAreaRoleOptions } = require('../roles/roleCreationPolicy');

const getPermissions = async (currentUser) => {
  const actorAreaId = getUserAreaId(currentUser)
    ?? getAreaRoleOptions(currentUser?.role?.code)?.areaId
    ?? null;
  const isGlobalAdmin = isAdmin(currentUser);
  const [permissions, areas] = await Promise.all([
    db.Permission.findAll({
      order: [
        ['module', 'ASC'],
        ['code', 'ASC'],
      ],
    }),
    db.Area.findAll({ attributes: ['id', 'code', 'name'] }),
  ]);

  return permissions.map((permission) => {
    const plainPermission = permission.get({ plain: true });

    return {
      id: plainPermission.id,
      name: plainPermission.name,
      code: plainPermission.code,
      module: plainPermission.module,
      description: plainPermission.description,
      area_ids: getPermissionAreaIds(plainPermission, areas),
      created_at: plainPermission.created_at,
      updated_at: plainPermission.updated_at,
    };
  }).filter((permission) => isGlobalAdmin || (actorAreaId && permission.area_ids.includes(Number(actorAreaId))));
};

module.exports = {
  getPermissions,
};
