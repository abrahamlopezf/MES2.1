'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../../database/models');
const rolesService = require('./roles.service');
const { createRoleSchema } = require('./roles.validator');

test('1c: SUPERADMIN puede crear rol personalizado libre (sin área ni plantilla) con cualquier combinación de permisos', async () => {
  const { error, value } = createRoleSchema.validate({
    name: 'Coordinador Multiarea',
    code: 'COORD_MULTI',
    description: 'Rol libre multi-área',
    area_id: null,
    template_role_id: null,
    permission_ids: [1, 2, 3],
  });
  assert.equal(error, undefined);
  assert.equal(value.area_id, null);
  assert.equal(value.template_role_id, null);

  const orig = {
    tx: models.sequelize.transaction,
    roleFindOne: models.Role.findOne,
    roleCreate: models.Role.create,
    permFindAll: models.Permission.findAll,
  };
  let createdPayload = null;
  let assignedPerms = null;
  try {
    models.sequelize.transaction = async (fn) => fn({});
    let findCalls = 0;
    models.Role.findOne = async () => {
      findCalls += 1;
      if (findCalls === 1) return null; // unique code check
      return {
        id: 77,
        name: createdPayload.name,
        code: createdPayload.code,
        description: createdPayload.description,
        is_system: false,
        is_active: true,
        area_id: createdPayload.area_id,
        subarea_id: createdPayload.subarea_id,
        level: createdPayload.level,
        permissions: assignedPerms,
      };
    };
    models.Permission.findAll = async () => [
      { id: 1, code: 'warehouse.read', name: 'Almacén', module: 'warehouse' },
      { id: 2, code: 'extrusion.read', name: 'Extrusión', module: 'extrusion' },
      { id: 3, code: 'corte.read', name: 'Corte', module: 'corte' },
    ];
    models.Role.create = async (data) => {
      createdPayload = data;
      return {
        id: 77,
        ...data,
        setPermissions: async (perms) => { assignedPerms = perms; },
      };
    };

    const res = await rolesService.createRole(value, { id: 1, role: { code: 'SUPERADMIN', level: 100 } });
    assert.equal(res.code, 'COORD_MULTI');
    assert.equal(res.area_id, null);
    assert.equal(res.permissions.length, 3);
    assert.equal(createdPayload.is_system, false);
  } finally {
    models.sequelize.transaction = orig.tx;
    models.Role.findOne = orig.roleFindOne;
    models.Role.create = orig.roleCreate;
    models.Permission.findAll = orig.permFindAll;
  }
});

test('1c & 1d: ADMIN/SUPERADMIN puede editar permisos de cualquier rol y desactivar roles personalizados sin usuarios activos', async () => {
  const orig = {
    tx: models.sequelize.transaction,
    roleFindOne: models.Role.findOne,
    permFindAll: models.Permission.findAll,
    userCount: models.User.count,
  };
  let updatedFields = null;
  let permsSet = null;
  try {
    models.sequelize.transaction = async (fn) => fn({});
    const mockRole = {
      id: 77,
      name: 'Coordinador Multiarea',
      code: 'COORD_MULTI',
      description: 'Desc',
      is_system: false,
      is_active: true,
      area_id: null,
      level: 50,
      permissions: [],
      update: async (fields) => { updatedFields = fields; Object.assign(mockRole, fields); },
      setPermissions: async (p) => { permsSet = p; mockRole.permissions = p; },
    };
    models.Role.findOne = async () => mockRole;
    models.Permission.findAll = async () => [
      { id: 1, code: 'warehouse.read', name: 'Almacén', module: 'warehouse' },
      { id: 4, code: 'telares.read', name: 'Telares', module: 'telares' },
    ];
    models.User.count = async () => 0;

    const edited = await rolesService.updateRole(77, { name: 'Coordinador Editado', permission_ids: [1, 4] }, { id: 2, role: { code: 'ADMIN', level: 90, area_id: null, subarea_id: null } });
    assert.equal(edited.name, 'Coordinador Editado');
    assert.equal(permsSet.length, 2);

    const deactivated = await rolesService.deleteRole(77, { id: 2, role: { code: 'ADMIN', level: 90, area_id: null, subarea_id: null } });
    assert.equal(updatedFields.is_active, false);
    assert.equal(deactivated.is_active, false);
  } finally {
    models.sequelize.transaction = orig.tx;
    models.Role.findOne = orig.roleFindOne;
    models.Permission.findAll = orig.permFindAll;
    models.User.count = orig.userCount;
  }
});
