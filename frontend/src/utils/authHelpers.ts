/**
 * Centralized authorization, supervisor role, and area helpers for frontend.
 */

export const ADMIN_ROLES = ['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'];

export const AREA_ADMIN_ROLES = [
  'ADMIN_EXT',
  'ADMIN_EXTRUSION',
  'ADMIN_ALM',
  'ADMIN_ALMACEN',
  'ADMIN_TELARES',
  'ADMIN_TEL',
  'ADMIN_LAMINADO',
  'ADMIN_GLOBO',
  'ADMIN_CORTE',
];

export const isAdminUser = (user: any): boolean => {
  if (!user) return false;
  const roleCode = String(
    typeof user?.role === 'string'
      ? user.role
      : user?.role?.code || user?.role?.name || ''
  ).toUpperCase();
  return ADMIN_ROLES.includes(roleCode);
};

export const isSupervisorUser = (user: any): boolean => {
  if (!user) return false;
  const roleCode = String(
    typeof user?.role === 'string'
      ? user.role
      : user?.role?.code || user?.role?.name || ''
  ).toUpperCase();
  const roleName = String(user?.role?.name || '').toUpperCase();
  return roleCode.startsWith('SUPERVISOR') || roleCode === 'SUP_ALM' || roleName.includes('SUPERVISOR');
};

export const isAreaAdminUser = (user: any): boolean => {
  if (!user) return false;
  if (isSupervisorUser(user)) return false;
  const roleCode = String(
    typeof user?.role === 'string'
      ? user.role
      : user?.role?.code || user?.role?.name || ''
  ).toUpperCase();
  return (
    AREA_ADMIN_ROLES.includes(roleCode)
  );
};

export const canViewCosts = (user: any): boolean => {
  if (!user) return false;
  // Supervisors of ANY area must NEVER see costs or cost calculations
  if (isSupervisorUser(user)) return false;
  const roleCode = String(
    typeof user?.role === 'string'
      ? user.role
      : user?.role?.code || user?.role?.name || ''
  ).toUpperCase();
  return (
    isAdminUser(user) ||
    isAreaAdminUser(user)
  );
};

export const canManageCosts = (user: any): boolean => {
  if (!user) return false;
  if (isSupervisorUser(user)) return false;
  return canViewCosts(user);
};

export const canManageUsers = (user: any): boolean => {
  if (!user) return false;
  const roleCode = String(typeof user?.role === 'string' ? user.role : user?.role?.code || '').toUpperCase();
  if (roleCode === 'SUP_ALM') return true;
  if (isSupervisorUser(user)) return false;
  return isAdminUser(user) || isAreaAdminUser(user);
};

export const getUserAreaCode = (user: any): string => {
  if (!user) return '';
  const roleCode = String(
    typeof user?.role === 'string'
      ? user.role
      : user?.role?.code || user?.role?.name || ''
  ).toUpperCase();

  // A role with an explicit area is authoritative if the user's cached area is stale.
  if (roleCode.includes('GLOBO')) return 'GLOBO';
  if (roleCode.includes('LAMINADO')) return 'LAMINADO';
  if (roleCode.includes('TELARES') || roleCode.startsWith('ADMIN_TEL')) return 'TELARES';
  if (roleCode.includes('EXTRUSION') || roleCode === 'ADMIN_EXT') return 'EXTRUSION';
  if (roleCode.includes('ALMACEN') || roleCode.includes('ALM') || roleCode === 'WAREHOUSEMAN') return 'ALMACEN';
  if (roleCode.includes('CORTE')) return 'CORTE';

  const areaCode = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  if (areaCode) return areaCode;

  const areaId = Number(user?.area?.id || user?.areaId || user?.role?.area?.id || user?.role?.area_id);
  if (areaId === 1) return 'ALMACEN';
  if (areaId === 2) return 'EXTRUSION';
  if (areaId === 3) return 'TELARES';
  if (areaId === 4) return 'LAMINADO';
  if (areaId === 5) return 'GLOBO';
  if (areaId === 6) return 'CORTE';

  return '';
};

export const getUserAreaId = (user: any): number | null => {
  if (!user) return null;
  const areaCode = getUserAreaCode(user);
  if (areaCode === 'ALMACEN') return 1;
  if (areaCode === 'EXTRUSION') return 2;
  if (areaCode === 'TELARES') return 3;
  if (areaCode === 'LAMINADO') return 4;
  if (areaCode === 'GLOBO') return 5;
  if (areaCode === 'CORTE') return 6;
  const id = user?.area?.id || user?.areaId || user?.role?.area?.id || user?.role?.area_id;
  if (id) return Number(id);
  return null;
};
