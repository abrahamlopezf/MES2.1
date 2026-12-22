const { Role } = require('../../database/models');
const { isAdmin, isSupervisor } = require('./accessRules');

const AREA_ADMIN_POLICIES = {
  ADMIN_ALM: { areaCode: 'ALMACEN', legacyAreaId: 1, operationalRoles: ['SUP_ALM', 'SUPERVISOR', 'WAREHOUSEMAN'] },
  ADMIN_ALMACEN: { areaCode: 'ALMACEN', legacyAreaId: 1, operationalRoles: ['SUP_ALM', 'SUPERVISOR', 'WAREHOUSEMAN'] },
  ADMIN_EXT: { areaCode: 'EXTRUSION', legacyAreaId: 2, operationalRoles: ['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION', 'OPERADOR_EXTRUSION'] },
  ADMIN_EXTRUSION: { areaCode: 'EXTRUSION', legacyAreaId: 2, operationalRoles: ['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION', 'OPERADOR_EXTRUSION'] },
  ADMIN_TELARES: { areaCode: 'TELARES', legacyAreaId: 3, operationalRoles: ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'] },
  ADMIN_TEL: { areaCode: 'TELARES', legacyAreaId: 3, operationalRoles: ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'] },
  ADMIN_LAMINADO: { areaCode: 'LAMINADO', legacyAreaId: 4, operationalRoles: ['SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO'] },
  ADMIN_GLOBO: { areaCode: 'GLOBO', legacyAreaId: 5, operationalRoles: ['SUPERVISOR_GLOBO', 'OPERADOR_GLOBO'] },
  ADMIN_CORTE: { areaCode: 'CORTE', legacyAreaId: 6, operationalRoles: ['SUPERVISOR_CORTE', 'OPERADOR_CORTE'] },
};

const roleCode = (role) => String(role?.code || '').trim().toUpperCase();
const ROLE_AREA_FALLBACKS = {
  ADMIN_EXT: 2,
  ADMIN_EXTRUSION: 2,
  SUPERVISOR_EXTRUSION: 2,
  SUPERVISOR_DE_EXTRUSION: 2,
  OPERADOR_EXTRUSION: 2,
  ADMIN_TELARES: 3,
  ADMIN_TEL: 3,
  SUPERVISOR_TELARES: 3,
  OPERADOR_TELARES: 3,
  ADMIN_ALM: 1,
  ADMIN_ALMACEN: 1,
  SUP_ALM: 1,
  SUPERVISOR: 1,
  WAREHOUSEMAN: 1,
};
const ROLE_AREA_CODE_FALLBACKS = {
  ADMIN_EXT: 'EXTRUSION',
  ADMIN_EXTRUSION: 'EXTRUSION',
  SUPERVISOR_EXTRUSION: 'EXTRUSION',
  SUPERVISOR_DE_EXTRUSION: 'EXTRUSION',
  OPERADOR_EXTRUSION: 'EXTRUSION',
  ADMIN_TELARES: 'TELARES',
  ADMIN_TEL: 'TELARES',
  SUPERVISOR_TELARES: 'TELARES',
  OPERADOR_TELARES: 'TELARES',
  ADMIN_ALM: 'ALMACEN',
  ADMIN_ALMACEN: 'ALMACEN',
  SUP_ALM: 'ALMACEN',
  SUPERVISOR: 'ALMACEN',
  WAREHOUSEMAN: 'ALMACEN',
  ADMIN_LAMINADO: 'LAMINADO',
  SUPERVISOR_LAMINADO: 'LAMINADO',
  OPERADOR_LAMINADO: 'LAMINADO',
  ADMIN_GLOBO: 'GLOBO',
  SUPERVISOR_GLOBO: 'GLOBO',
  OPERADOR_GLOBO: 'GLOBO',
  ADMIN_CORTE: 'CORTE',
  SUPERVISOR_CORTE: 'CORTE',
  OPERADOR_CORTE: 'CORTE',
};
const roleAreaId = (role) => {
  const areaId = role?.area_id ?? role?.area?.id ?? ROLE_AREA_FALLBACKS[roleCode(role)];
  return areaId == null ? null : Number(areaId);
};
const persistedRoleAreaId = (role) => {
  const areaId = role?.area_id ?? role?.area?.id;
  return areaId == null ? null : Number(areaId);
};
const explicitRoleAreaCode = (role) => {
  const code = role?.area?.code ?? role?.area_code ?? role?.areaCode;
  return code == null || String(code).trim() === '' ? null : String(code).trim().toUpperCase();
};
const roleAreaCode = (role) => explicitRoleAreaCode(role) || ROLE_AREA_CODE_FALLBACKS[roleCode(role)] || null;
const rolesShareArea = (leftRole, rightRole) => {
  const leftAreaCode = roleAreaCode(leftRole);
  const rightAreaCode = roleAreaCode(rightRole);
  const leftPersistedAreaId = persistedRoleAreaId(leftRole);
  const rightPersistedAreaId = persistedRoleAreaId(rightRole);
  if (leftAreaCode && rightAreaCode && leftAreaCode !== rightAreaCode) return false;
  if (leftAreaCode || rightAreaCode) {
    return leftPersistedAreaId == null || rightPersistedAreaId == null
      || leftPersistedAreaId === rightPersistedAreaId;
  }
  const leftAreaId = roleAreaId(leftRole);
  const rightAreaId = roleAreaId(rightRole);
  return leftAreaId != null && leftAreaId === rightAreaId;
};
const isWarehouseSupervisor = (role) => roleCode(role) === 'SUP_ALM'
  && (explicitRoleAreaCode(role) ? explicitRoleAreaCode(role) === 'ALMACEN' : roleAreaId(role) === 1);
const isRoleInSameAreaAtOrBelow = (actorRole, targetRole) => rolesShareArea(actorRole, targetRole)
  && Number(targetRole?.level) <= Number(actorRole?.level);
const getAreaAdminPolicy = (role) => AREA_ADMIN_POLICIES[roleCode(role)] || null;
const isAreaAdminRole = (role) => {
  const policy = getAreaAdminPolicy(role);
  if (!policy || role?.subarea_id != null) return false;
  const associatedAreaCode = explicitRoleAreaCode(role);
  return associatedAreaCode
    ? associatedAreaCode === policy.areaCode
    : roleAreaId(role) === policy.legacyAreaId;
};
const isRoleInArea = (actorRole, targetRole) => {
  const policy = getAreaAdminPolicy(actorRole);
  if (!policy || !isAreaAdminRole(actorRole)) return false;
  const targetAreaCode = roleAreaCode(targetRole);
  if (targetAreaCode && targetAreaCode !== policy.areaCode) return false;
  return rolesShareArea(actorRole, targetRole);
};

/**
 * Servicio de Autorización Centralizado
 * Implementa las reglas de jerarquía (levels) y ámbito (scope: area/subarea)
 * para la gestión de usuarios.
 */
class AuthorizationService {
  /**
   * Verifica si el usuario actual (actor) tiene permiso para interactuar con un rol objetivo
   * basándose en la jerarquía (level) y el ámbito (area/subarea).
   * 
   * @param {Object} actorRole - Instancia del rol del usuario que realiza la acción
   * @param {Object} targetRole - Instancia del rol sobre el cual se quiere accionar
   * @param {boolean} strictLevel - Si es true, exige que el targetRole.level sea estrictamente menor que actorRole.level
   * @returns {boolean}
   */
  static _hasScopeAccess(actorRole, targetRole, strictLevel = true) {
    if (!actorRole || !targetRole) return false;

    // SUPERADMIN must not be constrained by role hierarchy or area scope.
    if (String(actorRole.code || '').toUpperCase() === 'SUPERADMIN') return true;

    // 1. Verificación de Jerarquía (Level)
    if (strictLevel) {
      if (targetRole.level >= actorRole.level) return false;
    } else {
      if (targetRole.level > actorRole.level) return false;
    }

    // 2. Verificación de Ámbito (Scope)
    const actorCode = String(actorRole.code || '').toUpperCase();
    const roleAreaFallbacks = {
      ADMIN_EXT: 2,
      ADMIN_EXTRUSION: 2,
      SUPERVISOR_EXTRUSION: 2,
      OPERADOR_EXTRUSION: 2,
      ADMIN_ALM: 1,
      ADMIN_ALMACEN: 1,
      ADMIN_TELARES: 3,
      ADMIN_TEL: 3,
      SUPERVISOR_TELARES: 3,
      OPERADOR_TELARES: 3,
    };
    const actorAreaId = actorRole.area_id ?? roleAreaFallbacks[actorCode] ?? null;
    const isKnownAreaAdmin = Object.prototype.hasOwnProperty.call(roleAreaFallbacks, actorCode);
    const isActorGlobal = isAdmin({ role: actorRole }) || (!isKnownAreaAdmin && actorRole.area_id === null && actorRole.subarea_id === null);
    if (isActorGlobal) {
      return true; // Usuario global (ej. SUPERADMIN) tiene acceso a todas las áreas
    }

    const isActorAreaAdmin = actorAreaId !== null && actorRole.subarea_id === null;
    if (isActorAreaAdmin) {
      // Un administrador de área puede gestionar usuarios de su misma área
      return Number(targetRole.area_id) === Number(actorAreaId);
    }

    const isActorSubareaAdmin = actorRole.area_id !== null && actorRole.subarea_id !== null;
    if (isActorSubareaAdmin) {
      // Un administrador de subárea solo puede gestionar dentro de su subárea específica
      return (
        Number(targetRole.area_id) === Number(actorAreaId) &&
        targetRole.subarea_id === actorRole.subarea_id
      );
    }

    return false;
  }

  /**
   * Determina si el actor puede ver a un usuario.
   * Regla: Puede ver si el rol objetivo está dentro de su scope. 
   * El nivel (level) no tiene que ser estrictamente menor, puede ser igual (ej. ver a un par),
   * o incluso mayor si la política de la empresa lo requiere, pero limitaremos a <= level por seguridad.
   */
  static canViewUser(actorRole, targetUserRole) {
    if (isWarehouseSupervisor(actorRole)) return isRoleInSameAreaAtOrBelow(actorRole, targetUserRole);
    if (isSupervisor({ role: actorRole })) return false;
    if (isAreaAdminRole(actorRole)) return isRoleInArea(actorRole, targetUserRole);
    // Para ver, permitimos nivel igual (strictLevel = false)
    return this._hasScopeAccess(actorRole, targetUserRole, false);
  }

  /**
   * Determina si el actor puede gestionar (editar/actualizar perfil) a un usuario.
   * Regla: Puede gestionar si el targetUserRole.level < actorRole.level y está en su scope.
   */
  static canManageUser(actorRole, targetUserRole) {
    if (isWarehouseSupervisor(actorRole)) {
      return roleAreaCode(targetUserRole) === 'ALMACEN'
        && rolesShareArea(actorRole, targetUserRole)
        && Number(targetUserRole?.level) < Number(actorRole?.level);
    }
    if (isSupervisor({ role: actorRole })) return false;
    if (isAreaAdminRole(actorRole)) {
      const policy = getAreaAdminPolicy(actorRole);
      return isRoleInArea(actorRole, targetUserRole)
        && policy.operationalRoles.includes(roleCode(targetUserRole));
    }
    return this._hasScopeAccess(actorRole, targetUserRole, true);
  }

  /**
   * Determina si el actor puede deshabilitar a un usuario.
   * Regla: Igual a canManageUser.
   */
  static canDisableUser(actorRole, targetUserRole) {
    return this.canManageUser(actorRole, targetUserRole);
  }

  /**
   * Determina si el actor puede asignar un rol específico a un nuevo o existente usuario.
   * Regla: Puede asignar si newRole.level < actorRole.level y está en su scope.
   */
  static canAssignRole(actorRole, newRole) {
    if (isWarehouseSupervisor(actorRole)) {
      return roleAreaCode(newRole) === 'ALMACEN'
        && rolesShareArea(actorRole, newRole)
        && Number(newRole?.level) < Number(actorRole?.level);
    }
    if (isSupervisor({ role: actorRole })) return false;
    if (isAreaAdminRole(actorRole)) {
      const policy = getAreaAdminPolicy(actorRole);
      return isRoleInArea(actorRole, newRole)
        && policy.operationalRoles.includes(roleCode(newRole));
    }
    return this._hasScopeAccess(actorRole, newRole, true);
  }

  /**
   * Determina si el actor puede cambiar el rol de un usuario existente.
   * Regla: Debe tener permisos sobre el rol ACTUAL del usuario Y sobre el NUEVO rol.
   */
  static canChangeRole(actorRole, currentTargetRole, newTargetRole) {
    const canManageCurrent = this.canManageUser(actorRole, currentTargetRole);
    const canAssignNew = this.canAssignRole(actorRole, newTargetRole);
    return canManageCurrent && canAssignNew;
  }

  static isAreaAdminRole(role) {
    return isAreaAdminRole(role);
  }

  static getRoleAreaCode(role) {
    return roleAreaCode(role);
  }

  static canAdministerUsers(user) {
    if (!user) return false;
    if (isWarehouseSupervisor(user.role)) return true;
    if (isSupervisor(user)) return false;
    return isAdmin(user) || isAreaAdminRole(user.role);
  }
}

module.exports = AuthorizationService;
