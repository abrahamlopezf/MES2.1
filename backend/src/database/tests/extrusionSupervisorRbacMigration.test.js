'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261206140000-initialize-extrusion-supervisor-rbac');

const { PERMISSION_CODES, ROLE_CODE } = migration.__test;

function queryInterfaceFor({
  area = { id: 2 },
  role = null,
  permissions = PERMISSION_CODES,
  initialAssignments = [],
} = {}) {
  const statements = [];
  const assignments = new Set(initialAssignments);
  let savedRole = role ? { ...role } : null;
  let nextRoleId = 100;

  const query = async (sql, options = {}) => {
    statements.push({ sql, replacements: options.replacements || {} });

    if (sql.includes('FROM public.areas')) return [[area].filter(Boolean), {}];
    if (sql.includes('FROM public.roles') && sql.includes('FOR UPDATE')) {
      return [[savedRole].filter(Boolean), {}];
    }
    if (sql.includes('INSERT INTO public.roles')) {
      savedRole = {
        id: nextRoleId++,
        is_active: true,
        area_id: options.replacements.areaId,
        subarea_id: null,
        deleted_at: null,
      };
      return [[savedRole], {}];
    }
    if (sql.includes('FROM public.permissions') && sql.includes('FOR SHARE')) {
      return [permissions.map((code) => ({ code })), {}];
    }
    if (sql.includes('INSERT INTO public.role_permissions')) {
      for (const code of options.replacements.permissionCodes) assignments.add(code);
      return [[], {}];
    }
    throw new Error(`Consulta inesperada en el contrato de RBAC: ${sql}`);
  };

  return {
    statements,
    assignments,
    sequelize: {
      query,
      transaction: async (callback) => callback({ id: 'rbac-contract' }),
    },
  };
}

test('una instalación limpia crea el rol existente y asigna solo permisos explícitos', async () => {
  const queryInterface = queryInterfaceFor();
  await migration.up(queryInterface);

  const roleInsert = queryInterface.statements.find(({ sql }) => sql.includes('INSERT INTO public.roles'));
  const grants = queryInterface.statements.find(({ sql }) => sql.includes('INSERT INTO public.role_permissions'));
  assert.ok(roleInsert);
  assert.equal(roleInsert.replacements.roleCode, ROLE_CODE);
  assert.equal(roleInsert.replacements.areaId, 2);
  assert.ok(roleInsert.sql.includes('true, true, :areaId, NULL, 20'));
  assert.deepEqual([...queryInterface.assignments].sort(), [...PERMISSION_CODES].sort());
  assert.equal(queryInterface.statements.some(({ sql }) => /public\.users|SUPERADMIN|ADMIN_GENERAL/.test(sql)), false);
  assert.ok(grants.sql.includes('ON CONFLICT ON CONSTRAINT unique_role_permission'));
});

test('un rol compatible conserva atributos y agrega solamente los grants explícitos faltantes', async () => {
  const existingRole = { id: 8, is_active: true, area_id: 2, subarea_id: null, deleted_at: null };
  const queryInterface = queryInterfaceFor({
    role: existingRole,
    initialAssignments: [...PERMISSION_CODES.slice(0, 5), 'warehouse.read'],
  });
  await migration.up(queryInterface);

  assert.equal(queryInterface.statements.some(({ sql }) => sql.includes('INSERT INTO public.roles')), false);
  assert.equal(queryInterface.statements.some(({ sql }) => /UPDATE public\.roles|DELETE FROM public\.role_permissions/.test(sql)), false);
  assert.deepEqual([...queryInterface.assignments].sort(), [...PERMISSION_CODES, 'warehouse.read'].sort());
});

test('aborta ante área ausente o rol incompatible antes de asignar permisos', async (t) => {
  await t.test('área ausente', async () => {
    const queryInterface = queryInterfaceFor({ area: null });
    await assert.rejects(() => migration.up(queryInterface), /área activa EXTRUSION/);
    assert.equal(queryInterface.statements.some(({ sql }) => sql.includes('INSERT INTO public.roles')), false);
  });

  await t.test('rol asignado a otra área', async () => {
    const queryInterface = queryInterfaceFor({
      role: { id: 8, is_active: true, area_id: 3, subarea_id: null, deleted_at: null },
    });
    await assert.rejects(() => migration.up(queryInterface), /fuera del área EXTRUSION/);
    assert.equal(queryInterface.statements.some(({ sql }) => sql.includes('INSERT INTO public.role_permissions')), false);
  });

  await t.test('catálogo incompleto', async () => {
    const queryInterface = queryInterfaceFor({ permissions: PERMISSION_CODES.slice(1) });
    await assert.rejects(() => migration.up(queryInterface), /inventory\.view/);
    assert.equal(queryInterface.statements.some(({ sql }) => sql.includes('INSERT INTO public.role_permissions')), false);
  });
});

test('el rollback no revoca grants ni elimina un rol posiblemente utilizado', async () => {
  const queryInterface = queryInterfaceFor();
  await migration.down(queryInterface);
  assert.deepEqual(queryInterface.statements, []);
});
