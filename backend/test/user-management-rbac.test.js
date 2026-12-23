'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AuthorizationService = require('../src/shared/security/authorization.service');
const { Op } = require('sequelize');
const { getAreaRoleOptions, getRolesWhereForActor } = require('../src/modules/roles/roles.service');
const { User } = require('../src/database/models');
const { buildScopeWhereClause, getResponsibility, getUsers } = require('../src/modules/users/users.service');

const role = (code, area_id, level = 10, extra = {}) => ({ code, area_id, subarea_id: null, level, ...extra });

test('area admins manage only operational roles in their own area regardless of legacy role levels', () => {
  const extrusionAdmin = role('ADMIN_EXT', 2, 10);
  const supervisor = role('SUPERVISOR_EXTRUSION', 2, 50);
  const operator = role('OPERADOR_EXTRUSION', 2, 10);

  assert.equal(AuthorizationService.isAreaAdminRole(extrusionAdmin), true);
  assert.equal(AuthorizationService.canViewUser(extrusionAdmin, supervisor), true);
  assert.equal(AuthorizationService.canManageUser(extrusionAdmin, supervisor), true);
  assert.equal(AuthorizationService.canAssignRole(extrusionAdmin, supervisor), true);
  assert.equal(AuthorizationService.canChangeRole(extrusionAdmin, operator, supervisor), true);
});

test('area admins cannot manage users or assign roles outside their area or elevate to admin/global roles', () => {
  const telaresAdmin = role('ADMIN_TELARES', 3);
  assert.equal(AuthorizationService.canViewUser(telaresAdmin, role('OPERADOR_TELARES', 2)), false);
  assert.equal(AuthorizationService.canManageUser(telaresAdmin, role('ADMIN_TELARES', 3)), false);
  assert.equal(AuthorizationService.canAssignRole(telaresAdmin, role('ADMIN_GENERAL', null, 90)), false);
  assert.equal(AuthorizationService.canAssignRole(telaresAdmin, role('SUPERVISOR_TELARES', 4)), false);
});

test('extrusion admin can see legacy supervisor roles with a missing area_id, but not other areas', () => {
  const extrusionAdmin = role('ADMIN_EXTRUSION', 2, 10);
  const legacySupervisor = role('SUPERVISOR_DE_EXTRUSION', null, 50);
  const otherAreaOperator = role('OPERADOR_TELARES', null, 10);

  assert.equal(AuthorizationService.canViewUser(extrusionAdmin, legacySupervisor), true);
  assert.equal(AuthorizationService.canViewUser(extrusionAdmin, otherAreaOperator), false);

  const scope = buildScopeWhereClause(extrusionAdmin);
  assert.equal(scope[Op.or][0]['$role.area_id$'], 2);
  assert.equal(scope[Op.or][1][Op.and][0]['$role.area_id$'], null);
  assert.deepEqual(scope[Op.or][1][Op.and][1]['$role.code$'][Op.in], [
    'ADMIN_EXT', 'ADMIN_EXTRUSION', 'SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION', 'OPERADOR_EXTRUSION',
  ]);
});

test('all supervisor roles are denied user administration even if their legacy hierarchy would allow it', () => {
  for (const supervisorRole of [
    role('SUPERVISOR_EXTRUSION', 2, 50),
    role('SUPERVISOR_TELARES', 3, 10),
    role('SUPERVISOR_LAMINADO', 4, 50),
    role('SUPERVISOR_GLOBO', 5, 50),
    role('SUPERVISOR_CORTE', 6, 20),
    role('SUPERVISOR', 1, 20),
  ]) {
    assert.equal(AuthorizationService.canAdministerUsers({ role: supervisorRole }), false, supervisorRole.code);
    assert.equal(AuthorizationService.canViewUser(supervisorRole, role('OPERADOR_EXTRUSION', 2)), false, supervisorRole.code);
    assert.equal(AuthorizationService.canManageUser(supervisorRole, role('OPERADOR_EXTRUSION', 2)), false, supervisorRole.code);
    assert.equal(AuthorizationService.canAssignRole(supervisorRole, role('OPERADOR_EXTRUSION', 2)), false, supervisorRole.code);
  }
});

test('global administrators retain cross-area user management', () => {
  const adminGeneral = role('ADMIN_GENERAL', null, 90);
  assert.equal(AuthorizationService.canAdministerUsers({ role: adminGeneral }), true);
  assert.equal(AuthorizationService.canViewUser(adminGeneral, role('OPERADOR_GLOBO', 5)), true);
  assert.equal(AuthorizationService.canManageUser(adminGeneral, role('SUPERVISOR_CORTE', 6, 20)), true);
  assert.equal(AuthorizationService.canAssignRole(adminGeneral, role('ADMIN_LAMINADO', 4, 10)), true);
});

test('only recognized area admins receive user-management access', () => {
  assert.equal(AuthorizationService.canAdministerUsers({ role: role('ADMIN_GLOBO', 5) }), true);
  assert.equal(AuthorizationService.canAdministerUsers({ role: role('ADMIN_FINANCE', null, 10) }), false);
  assert.equal(AuthorizationService.canAdministerUsers({ role: role('OPERADOR_TELARES', 3) }), false);
});

test('laminado and globo admins receive only their area operational role options', () => {
  assert.deepEqual(getAreaRoleOptions('ADMIN_LAMINADO'), {
    roles: ['SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO'],
    areaId: 4,
  });
  assert.deepEqual(getAreaRoleOptions('ADMIN_GLOBO'), {
    roles: ['SUPERVISOR_GLOBO', 'OPERADOR_GLOBO'],
    areaId: 5,
  });
  assert.equal(getAreaRoleOptions('ADMIN_GENERAL'), null);

  const laminadoAdmin = role('ADMIN_LAMINADO', 4);
  assert.equal(AuthorizationService.canAssignRole(laminadoAdmin, role('SUPERVISOR_LAMINADO', 4)), true);
  assert.equal(AuthorizationService.canAssignRole(laminadoAdmin, role('OPERADOR_GLOBO', 5)), false);
  const globoAdmin = role('ADMIN_GLOBO', 5);
  assert.equal(AuthorizationService.canAssignRole(globoAdmin, role('SUPERVISOR_GLOBO', 5)), true);
  assert.equal(AuthorizationService.canAssignRole(globoAdmin, role('OPERADOR_LAMINADO', 4)), false);
});

test('area role selector ignores inconsistent legacy levels but stays allowlisted to its area', () => {
  const where = getRolesWhereForActor({
    role: { code: 'ADMIN_EXTRUSION', area_id: 2, subarea_id: null, level: 10 },
  });

  assert.equal(where.level, undefined);
  assert.deepEqual(where.code[Op.in], ['SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION']);
  assert.equal(where[Op.and][0][Op.or].some((scope) => scope.area_id === 2), true);
  assert.equal(where[Op.and][0][Op.or].some((scope) => scope.area_id === null), true);
  assert.equal(where.code[Op.in].includes('ADMIN_EXTRUSION'), false);
  assert.equal(where.code[Op.in].includes('SUPERADMIN'), false);
});

test('area administrators use the associated area identity when database IDs differ from legacy IDs', () => {
  const profiles = [
    { code: 'ADMIN_ALM', areaId: 4, areaCode: 'ALMACEN', target: 'WAREHOUSEMAN' },
    { code: 'ADMIN_EXT', areaId: 1, areaCode: 'EXTRUSION', target: 'OPERADOR_EXTRUSION' },
    { code: 'ADMIN_TELARES', areaId: 2, areaCode: 'TELARES', target: 'OPERADOR_TELARES' },
  ];

  for (const profile of profiles) {
    const area = { id: profile.areaId, code: profile.areaCode };
    const actor = role(profile.code, profile.areaId, 10, { area });
    const allowedTarget = role(profile.target, profile.areaId, 1, { area });
    const otherArea = profile.areaCode === 'TELARES'
      ? { id: 1, code: 'EXTRUSION', target: 'OPERADOR_EXTRUSION' }
      : { id: 2, code: 'TELARES', target: 'OPERADOR_TELARES' };
    const otherAreaTarget = role(otherArea.target, otherArea.id, 1, { area: otherArea });

    assert.equal(AuthorizationService.canAdministerUsers({ role: actor }), true, profile.code);
    assert.equal(AuthorizationService.canViewUser(actor, allowedTarget), true, profile.code);
    assert.equal(AuthorizationService.canManageUser(actor, allowedTarget), true, profile.code);
    assert.equal(AuthorizationService.canAssignRole(actor, allowedTarget), true, profile.code);
    assert.equal(AuthorizationService.canManageUser(actor, otherAreaTarget), false, profile.code);
    assert.equal(AuthorizationService.canAssignRole(actor, role('SUPERADMIN', null, 99)), false, profile.code);

    const scope = buildScopeWhereClause(actor);
    assert.equal(scope[Op.or][0]['$role.area_id$'], profile.areaId, profile.code);
    assert.equal(scope[Op.or][1][Op.and][1]['$role.code$'][Op.in].includes(profile.target), true, profile.code);
  }
});

test('area responsibility protection resolves by associated area and fails closed on mismatch', () => {
  assert.deepEqual(
    getResponsibility(role('ADMIN_ALM', 4, 10, { area: { id: 4, code: 'ALMACEN' } })),
    { areaCode: 'ALMACEN', kind: 'ADMIN', areaId: 4, misconfigured: false },
  );
  assert.deepEqual(
    getResponsibility(role('SUPERVISOR_EXTRUSION', 1, 20, { area: { id: 1, code: 'EXTRUSION' } })),
    { areaCode: 'EXTRUSION', kind: 'SUPERVISOR', areaId: 1, misconfigured: false },
  );
  assert.deepEqual(
    getResponsibility(role('ADMIN_ALM', 1, 10, { area: { id: 1, code: 'EXTRUSION' } })),
    { areaCode: 'ALMACEN', kind: 'ADMIN', areaId: 1, misconfigured: true },
  );
});

test('user listing returns only the requesting area when live area IDs are non-sequential', async () => {
  const originalFindAll = User.findAll;
  const warehouse = { id: 4, code: 'ALMACEN', name: 'Almacén', is_active: true };
  const telares = { id: 2, code: 'TELARES', name: 'Telares', is_active: true };
  const actorRole = role('ADMIN_ALM', 4, 10, { area: warehouse });
  User.findAll = async (options) => {
    assert.equal(options.where[Op.or][0]['$role.area_id$'], 4);
    return [
      { id: 101, first_name: 'QA', last_name: 'Almacen', username: 'qa-warehouse', is_active: true, role: role('WAREHOUSEMAN', 4, 1, { area: warehouse }) },
      { id: 102, first_name: 'QA', last_name: 'Telares', username: 'qa-telares', is_active: true, role: role('OPERADOR_TELARES', 2, 1, { area: telares }) },
    ];
  };

  try {
    const users = await getUsers({ role: actorRole });
    assert.deepEqual(users.map((user) => user.username), ['qa-warehouse']);
  } finally {
    User.findAll = originalFindAll;
  }
});
