'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canCreateAnyRole,
  canCreateRoleFromTemplate,
  canAssignPermissionToArea,
  getPermissionAreaIds,
  getAreaRoleOptions,
  getRoleAreaId,
  getAreaTemplateRoleCodes,
} = require('../src/modules/roles/roleCreationPolicy');
const AuthorizationService = require('../src/shared/security/authorization.service');

test('area admin can create roles only from lower-level templates in the same area', () => {
  const warehouseAdmin = { code: 'ADMIN_ALM', area_id: 1, level: 50 };
  assert.equal(canCreateAnyRole(warehouseAdmin), true);
  assert.equal(canCreateRoleFromTemplate(warehouseAdmin, { code: 'WAREHOUSEMAN', area_id: 1, level: 10, is_active: true }, 1), true);
  assert.equal(canCreateRoleFromTemplate(warehouseAdmin, { code: 'SUPERVISOR_EXTRUSION', area_id: 2, level: 20, is_active: true }, 2), false);
  assert.equal(canCreateRoleFromTemplate(warehouseAdmin, { code: 'WAREHOUSEMAN', area_id: 1, level: 10, is_active: true }, 2), false);
  assert.equal(canCreateRoleFromTemplate(warehouseAdmin, { code: 'ADMIN_ALM', area_id: 1, level: 50, is_active: true }, 1), false);
});

test('global admins can create an area-bound role from any area template', () => {
  const globalAdmin = { code: 'ADMIN_GENERAL', level: 90 };
  assert.equal(canCreateAnyRole(globalAdmin), true);
  assert.equal(canCreateRoleFromTemplate(globalAdmin, { code: 'OPERADOR_TELARES', area_id: 3, level: 10, is_active: true }, 3), true);
  assert.equal(canCreateRoleFromTemplate(globalAdmin, { code: 'OPERADOR_TELARES', area_id: 3, level: 10, is_active: true }, 4), false);
  assert.equal(canCreateRoleFromTemplate(globalAdmin, { code: 'SUPERADMIN', area_id: null, level: 100, is_active: true }, 3), false);
});

test('area administrator profiles remain usable as area templates when legacy area_id is null', () => {
  const globalAdmin = { code: 'ADMIN_GENERAL', level: 90 };
  const legacyWarehouseAdmin = { code: 'ADMIN_ALM', area_id: null, level: 50, is_active: true };
  assert.equal(getRoleAreaId(legacyWarehouseAdmin), 1);
  assert.equal(getAreaTemplateRoleCodes(1).includes('ADMIN_ALM'), true);
  assert.equal(canCreateRoleFromTemplate(globalAdmin, legacyWarehouseAdmin, 1), true);
  assert.equal(canCreateRoleFromTemplate(globalAdmin, legacyWarehouseAdmin, 2), false);
  assert.equal(canCreateRoleFromTemplate({ code: 'ADMIN_ALM', area_id: 1, level: 50 }, legacyWarehouseAdmin, 1), false);
});

test('permission catalog is available by selected area, including common scoped permissions', () => {
  assert.deepEqual(getPermissionAreaIds({ code: 'warehouse.read', module: 'Almacén' }), [1]);
  assert.deepEqual(getPermissionAreaIds({ code: 'extrusion.runs.manage', module: 'Extrusión' }), [2]);
  assert.deepEqual(getPermissionAreaIds({ code: 'roles.create', module: 'roles' }), [1, 2, 3, 4, 5, 6]);
  assert.equal(canAssignPermissionToArea({ code: 'warehouse.dispose', module: 'Almacén' }, 1), true);
  assert.equal(canAssignPermissionToArea({ code: 'warehouse.dispose', module: 'Almacén' }, 2), false);
  assert.deepEqual(getPermissionAreaIds({ code: 'global.reports.view', module: 'System' }), []);
  assert.deepEqual(getPermissionAreaIds(
    { code: 'custom.audit.view', module: 'Confección' },
    [{ id: 7, code: 'CONFECCION', name: 'Confección' }]
  ), [7]);
  assert.deepEqual(getPermissionAreaIds({ code: 'roles.read', module: 'roles' }, [{ id: 7, code: 'CONFECCION', name: 'Confección' }]), [7]);
});

test('area administrator scope resolves from technical role code', () => {
  assert.deepEqual(getAreaRoleOptions('ADMIN_ALM'), {
    roles: ['SUP_ALM', 'SUPERVISOR', 'WAREHOUSEMAN'],
    areaId: 1,
  });
  assert.equal(getAreaRoleOptions('SUP_ALM'), null);
  assert.equal(canCreateAnyRole({ code: 'SUP_ALM', area_id: 1, level: 20 }), false);
});

test('warehouse supervisor can view peers and manage only lower-level warehouse users', () => {
  const supervisor = { code: 'SUP_ALM', area_id: 1, level: 20 };
  const peer = { code: 'SUP_ALM', area_id: 1, level: 20 };
  const operator = { code: 'WAREHOUSEMAN', area_id: 1, level: 10 };
  const otherAreaOperator = { code: 'OPERADOR_TELARES', area_id: 3, level: 10 };

  assert.equal(AuthorizationService.canAdministerUsers({ role: supervisor }), true);
  assert.equal(AuthorizationService.canViewUser(supervisor, peer), true);
  assert.equal(AuthorizationService.canManageUser(supervisor, peer), false);
  assert.equal(AuthorizationService.canManageUser(supervisor, operator), true);
  assert.equal(AuthorizationService.canAssignRole(supervisor, operator), true);
  assert.equal(AuthorizationService.canViewUser(supervisor, otherAreaOperator), false);
  assert.equal(AuthorizationService.canManageUser(supervisor, otherAreaOperator), false);
});

test('warehouse administrator can view same-rank peers but cannot edit or assign same-rank roles', () => {
  const administrator = { code: 'ADMIN_ALM', area_id: 1, level: 50 };
  const peer = { code: 'ADMIN_ALM', area_id: 1, level: 50 };
  assert.equal(AuthorizationService.canViewUser(administrator, peer), true);
  assert.equal(AuthorizationService.canManageUser(administrator, peer), false);
  assert.equal(AuthorizationService.canAssignRole(administrator, peer), false);
});
