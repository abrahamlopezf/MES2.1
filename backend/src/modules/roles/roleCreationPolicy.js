'use strict';

const GLOBAL_ADMIN_CODES = new Set(['SUPERADMIN', 'ADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL']);
const AREA_ADMIN_AREAS = {
  ADMIN_ALM: 1,
  ADMIN_ALMACEN: 1,
  ADMIN_EXT: 2,
  ADMIN_EXTRUSION: 2,
  ADMIN_TELARES: 3,
  ADMIN_TEL: 3,
  ADMIN_LAMINADO: 4,
  ADMIN_GLOBO: 5,
  ADMIN_CORTE: 6,
};
const AREA_ASSIGNABLE_ROLE_CODES = {
  ADMIN_ALM: ['SUP_ALM', 'SUPERVISOR', 'WAREHOUSEMAN'],
  ADMIN_ALMACEN: ['SUP_ALM', 'SUPERVISOR', 'WAREHOUSEMAN'],
  ADMIN_EXT: ['SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION'],
  ADMIN_EXTRUSION: ['SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION'],
  ADMIN_TELARES: ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'],
  ADMIN_TEL: ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'],
  ADMIN_LAMINADO: ['SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO'],
  ADMIN_GLOBO: ['SUPERVISOR_GLOBO', 'OPERADOR_GLOBO'],
  ADMIN_CORTE: ['SUPERVISOR_CORTE', 'OPERADOR_CORTE'],
};
const ROLE_AREA_IDS = {
  ADMIN_ALM: 1, ADMIN_ALMACEN: 1, SUP_ALM: 1, SUPERVISOR: 1, WAREHOUSEMAN: 1,
  ADMIN_EXT: 2, ADMIN_EXTRUSION: 2, SUPERVISOR_EXTRUSION: 2, OPERADOR_EXTRUSION: 2,
  ADMIN_TELARES: 3, ADMIN_TEL: 3, SUPERVISOR_TELARES: 3, OPERADOR_TELARES: 3,
  ADMIN_LAMINADO: 4, SUPERVISOR_LAMINADO: 4, OPERADOR_LAMINADO: 4,
  ADMIN_GLOBO: 5, SUPERVISOR_GLOBO: 5, OPERADOR_GLOBO: 5,
  ADMIN_CORTE: 6, SUPERVISOR_CORTE: 6, OPERADOR_CORTE: 6,
};
const AREA_IDS = [...new Set(Object.values(AREA_ADMIN_AREAS))];
const COMMON_SCOPED_PERMISSION_PREFIXES = [
  'users.',
  'roles.',
  'dashboard.',
  'qr.',
  'identity.',
  'traceability.',
  'operations.area.',
];
const PERMISSION_AREA_PREFIXES = {
  1: ['warehouse.', 'inventory.', 'materials.', 'lotes.'],
  2: ['extrusion.', 'formulas.', 'mixing.'],
  3: ['telares.', 'loom.'],
  4: ['laminado.'],
  5: ['globo.'],
  6: ['corte.'],
};
const PERMISSION_MODULE_AREAS = {
  warehouse: 1,
  almacen: 1,
  materials: 1,
  materiales: 1,
  extrusion: 2,
  extrusión: 2,
  formulas: 2,
  fórmulas: 2,
  telares: 3,
  looms: 3,
  laminado: 4,
  globo: 5,
  corte: 6,
};

const getRoleCode = (role) => String(role?.code || '').trim().toUpperCase();
const getRoleAreaId = (role) => role?.area_id == null
  ? (ROLE_AREA_IDS[getRoleCode(role)] || null)
  : Number(role.area_id);

const getAreaTemplateRoleCodes = (areaId) => Object.entries(ROLE_AREA_IDS)
  .filter(([, roleAreaId]) => roleAreaId === Number(areaId))
  .map(([roleCode]) => roleCode);

const canCreateRoleFromTemplate = (actorRole, templateRole, requestedAreaId) => {
  const actorCode = getRoleCode(actorRole);
  const templateAreaId = getRoleAreaId(templateRole);
  const areaId = Number(requestedAreaId);
  if (!templateAreaId || !areaId || templateAreaId !== areaId || templateRole?.is_active === false) return false;
  if (GLOBAL_ADMIN_CODES.has(actorCode)) return !GLOBAL_ADMIN_CODES.has(getRoleCode(templateRole));

  const actorAreaId = actorRole?.area_id == null ? AREA_ADMIN_AREAS[actorCode] : Number(actorRole.area_id);
  return Boolean(AREA_ADMIN_AREAS[actorCode]
    && actorAreaId === AREA_ADMIN_AREAS[actorCode]
    && templateAreaId === actorAreaId
    && Number(templateRole?.level) < Number(actorRole?.level));
};

const normalizeAreaLabel = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .trim()
  .toLowerCase();

const getPermissionAreaIds = (permission, areas = []) => {
  const code = String(permission?.code || '').trim().toLowerCase();
  const module = normalizeAreaLabel(permission?.module);
  const allAreaIds = areas.length ? areas.map((area) => Number(area.id)) : AREA_IDS;

  for (const [areaId, prefixes] of Object.entries(PERMISSION_AREA_PREFIXES)) {
    if (prefixes.some((prefix) => code.startsWith(prefix))) return [Number(areaId)];
  }

  if (COMMON_SCOPED_PERMISSION_PREFIXES.some((prefix) => code.startsWith(prefix))) return allAreaIds;

  const moduleAreaId = PERMISSION_MODULE_AREAS[module];
  if (moduleAreaId) return [moduleAreaId];

  const matchingArea = areas.find((area) => [area.code, area.name].some((label) => normalizeAreaLabel(label) === module));
  return matchingArea ? [Number(matchingArea.id)] : [];
};

const canAssignPermissionToArea = (permission, areaId, areas = []) => getPermissionAreaIds(permission, areas).includes(Number(areaId));

const canCreateAnyRole = (actorRole) => GLOBAL_ADMIN_CODES.has(getRoleCode(actorRole))
  || Boolean(AREA_ADMIN_AREAS[getRoleCode(actorRole)]);

const getAreaRoleOptions = (roleCode) => {
  const normalizedCode = String(roleCode || '').toUpperCase();
  const areaId = AREA_ADMIN_AREAS[normalizedCode];
  const roles = AREA_ASSIGNABLE_ROLE_CODES[normalizedCode];
  return areaId && roles ? { roles, areaId } : null;
};

module.exports = {
  AREA_ADMIN_AREAS,
  canCreateAnyRole,
  canCreateRoleFromTemplate,
  canAssignPermissionToArea,
  getPermissionAreaIds,
  getAreaRoleOptions,
  getRoleAreaId,
  getAreaTemplateRoleCodes,
};
