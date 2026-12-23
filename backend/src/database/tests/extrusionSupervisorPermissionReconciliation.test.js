'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261207100000-reconcile-extrusion-supervisor-permissions');

const { PERMISSION_CODES, LEGACY_NON_PROFILE_PERMISSION_CODES, ROLE_CODE } = migration.__test;

function queryInterfaceFor({
  role = { id: 8, is_active: true, deleted_at: null, subarea_id: null, area_code: 'EXTRUSION' },
  permissionCodes = [...PERMISSION_CODES, ...LEGACY_NON_PROFILE_PERMISSION_CODES],
  assignments = [...LEGACY_NON_PROFILE_PERMISSION_CODES, ...PERMISSION_CODES],
} = {}) {
  const statements = [];
  const currentAssignments = new Set(assignments);

  return {
    statements,
    assignments: currentAssignments,
    sequelize: {
      async query(sql, options = {}) {
        const replacements = options.replacements || {};
        statements.push({ sql, replacements });

        if (sql.includes('FROM public.roles AS role')) return [Array.isArray(role) ? role : [role].filter(Boolean), {}];
        if (sql.includes('FROM public.permissions') && sql.includes('FOR SHARE')) {
          return [permissionCodes.map((code) => ({ code })), {}];
        }
        if (sql.includes('INSERT INTO public.role_permissions')) {
          for (const code of replacements.permissionCodes) currentAssignments.add(code);
          return [[], {}];
        }
        throw new Error(`Consulta inesperada en el contrato RBAC: ${sql}`);
      },
      async transaction(callback) {
        return callback({ id: 'rbac-reconciliation-contract' });
      },
    },
  };
}

test('agrega el perfil operativo en una instalación limpia sin tocar usuarios ni roles globales', async () => {
  const queryInterface = queryInterfaceFor({ assignments: [] });
  await migration.up(queryInterface);

  assert.deepEqual([...queryInterface.assignments].sort(), [...PERMISSION_CODES].sort());
  assert.equal(queryInterface.statements.some(({ sql }) => /public\.users|DELETE FROM public\.roles|DELETE FROM public\.role_permissions/.test(sql)), false);
  assert.ok(queryInterface.statements.some(({ sql }) => sql.includes('WHERE role.code = :roleCode')));
});

test('conserva grants existentes adicionales y no debilita el trigger de Master Data', async () => {
  const legacyAssignments = [...LEGACY_NON_PROFILE_PERMISSION_CODES, ...PERMISSION_CODES, 'warehouse.read'];
  const queryInterface = queryInterfaceFor({ assignments: legacyAssignments });
  await migration.up(queryInterface);

  assert.deepEqual([...queryInterface.assignments].sort(), legacyAssignments.sort());
  assert.equal(queryInterface.statements.some(({ sql }) => /DELETE FROM public\.role_permissions|DISABLE TRIGGER|DROP TRIGGER/.test(sql)), false);
});

test('aborta antes de modificar permisos cuando el rol no es el supervisor activo de Extrusión', async (t) => {
  await t.test('rol de otra área', async () => {
    const queryInterface = queryInterfaceFor({ role: { id: 8, is_active: true, deleted_at: null, subarea_id: null, area_code: 'TELARES' } });
    await assert.rejects(() => migration.up(queryInterface), /rol activo y único del área EXTRUSION/);
    assert.equal(queryInterface.statements.some(({ sql }) => /INSERT INTO public\.role_permissions|DELETE FROM public\.role_permissions/.test(sql)), false);
  });

  await t.test('rol duplicado', async () => {
    const queryInterface = queryInterfaceFor({ role: [
      { id: 8, is_active: true, deleted_at: null, subarea_id: null, area_code: 'EXTRUSION' },
      { id: 9, is_active: true, deleted_at: null, subarea_id: null, area_code: 'EXTRUSION' },
    ] });
    await assert.rejects(() => migration.up(queryInterface), /rol activo y único del área EXTRUSION/);
    assert.equal(queryInterface.statements.some(({ sql }) => /INSERT INTO public\.role_permissions|DELETE FROM public\.role_permissions/.test(sql)), false);
  });

  await t.test('catálogo incompleto', async () => {
    const queryInterface = queryInterfaceFor({ permissionCodes: PERMISSION_CODES.slice(1) });
    await assert.rejects(() => migration.up(queryInterface), /charts\.read/);
    assert.equal(queryInterface.statements.some(({ sql }) => /INSERT INTO public\.role_permissions|DELETE FROM public\.role_permissions/.test(sql)), false);
  });
});

test('el rollback no reasigna permisos que el esquema considera restringidos', async () => {
  const queryInterface = queryInterfaceFor();
  await migration.down(queryInterface);
  assert.deepEqual(queryInterface.statements, []);
});

test('el perfil versionado contiene 19 permisos y documenta los tres grants heredados fuera del perfil', () => {
  assert.equal(PERMISSION_CODES.length, 19);
  assert.deepEqual(LEGACY_NON_PROFILE_PERMISSION_CODES, ['formulas.read', 'qr.create', 'qr.generate']);
  assert.equal(ROLE_CODE, 'SUPERVISOR_EXTRUSION');
});
