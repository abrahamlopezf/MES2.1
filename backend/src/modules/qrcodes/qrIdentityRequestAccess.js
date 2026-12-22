'use strict';

const GLOBAL_ROLES = new Set(['SUPERADMIN', 'ADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL']);

// Role/area pairings are explicit. Area IDs are resolved from the authenticated
// role/area association because IDs vary between installations.
const ROLE_AREA = Object.freeze({
  ADMIN_ALM: { code: 'ALMACEN', warehouse: true },
  ADMIN_ALMACEN: { code: 'ALMACEN', warehouse: true },
  SUPERVISOR_ALMACEN: { code: 'ALMACEN', warehouse: true },
  WAREHOUSEMAN: { code: 'ALMACEN', warehouse: true },
  SUPERVISOR: { code: 'ALMACEN', warehouse: true },
  ADMIN_EXT: { code: 'EXTRUSION' },
  ADMIN_EXTRUSION: { code: 'EXTRUSION' },
  SUPERVISOR_EXTRUSION: { code: 'EXTRUSION' },
  OPERADOR_EXTRUSION: { code: 'EXTRUSION' },
  ADMIN_TELARES: { code: 'TELARES' },
  ADMIN_TEL: { code: 'TELARES' },
  SUPERVISOR_TELARES: { code: 'TELARES' },
  OPERADOR_TELARES: { code: 'TELARES' },
  ADMIN_LAMINADO: { code: 'LAMINADO' },
  SUPERVISOR_LAMINADO: { code: 'LAMINADO' },
  OPERADOR_LAMINADO: { code: 'LAMINADO' },
  ADMIN_GLOBO: { code: 'GLOBO' },
  SUPERVISOR_GLOBO: { code: 'GLOBO' },
  OPERADOR_GLOBO: { code: 'GLOBO' },
  ADMIN_CORTE: { code: 'CORTE' },
  SUPERVISOR_CORTE: { code: 'CORTE' },
  OPERADOR_CORTE: { code: 'CORTE' },
});

const getRoleCode = (user) => String(typeof user?.role === 'string' ? user.role : user?.role?.code || '').trim().toUpperCase();
const getPolicy = (user) => ROLE_AREA[getRoleCode(user)] || null;

const getAreaClaims = (user) => {
  const codes = [user?.area?.code, user?.role?.area?.code]
    .filter((value) => value !== undefined && value !== null && String(value).trim() !== '')
    .map((value) => String(value).trim().toUpperCase());
  const rawIds = [user?.area?.id, user?.areaId, user?.role?.area?.id, user?.role?.area_id]
    .filter((value) => value !== undefined && value !== null && value !== '');
  const ids = rawIds.map(Number);
  return { codes, ids };
};

const isAreaClaimConsistent = (user, policy) => {
  if (!policy) return false;
  const { codes, ids } = getAreaClaims(user);
  if (!codes.length || codes.some((code) => code !== policy.code)) return false;
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return false;
  return new Set(ids).size === 1;
};

const getAreaCode = (user) => {
  const policy = getPolicy(user);
  return isAreaClaimConsistent(user, policy) ? policy.code : '';
};

const getAreaId = (user) => {
  const policy = getPolicy(user);
  if (!isAreaClaimConsistent(user, policy)) return null;
  return getAreaClaims(user).ids[0];
};

const isWarehouseQrClerk = (user) => {
  const policy = getPolicy(user);
  return !GLOBAL_ROLES.has(getRoleCode(user)) && Boolean(policy?.warehouse && isAreaClaimConsistent(user, policy));
};

const canRequestQrForOwnArea = (user) => {
  const roleCode = getRoleCode(user);
  const policy = getPolicy(user);
  return !GLOBAL_ROLES.has(roleCode) && Boolean(policy && !policy.warehouse && isAreaClaimConsistent(user, policy));
};

module.exports = { canRequestQrForOwnArea, getAreaCode, getAreaId, isWarehouseQrClerk };
