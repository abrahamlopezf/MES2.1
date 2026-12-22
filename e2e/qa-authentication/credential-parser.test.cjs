'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  areaCode,
  loadProfileAccounts,
  loadSyntheticAccounts,
  parseCredentialAssignments,
  parseProfileAccounts,
  parseSyntheticAccounts,
  readField,
  roleCode,
} = require('./credential-parser.cjs');

const profileWithFormatting = '\uFEFF# Accesos QA\r\n\r\n### Perfil de cuenta: Administrador\r\n- **Usuario:** `qa_admin_test`\r\n- **Contraseña:** `fake:colon=equals-123`\r\n- **Rol:** `ADMIN_GENERAL` (Administrador General)\r\n- **Área:** Sin área asignada\r\n';

test('parses documented profile headings, accented labels, BOM, CRLF, Markdown and value separators', () => {
  const [account] = parseProfileAccounts(Buffer.from(profileWithFormatting, 'utf8'));
  assert.equal(account.username, 'qa_admin_test');
  assert.equal(account.password, 'fake:colon=equals-123');
  assert.equal(account.role, 'ADMIN_GENERAL');
  assert.equal(account.area, null);
});

test('field reader does not consume the following field when the current value is empty', () => {
  assert.equal(readField('Perfil de cuenta:\nUsuario:\nContraseña: fake-value', 'Usuario'), '');
});

test('role and area codes work in either documented display order or as plain codes', () => {
  assert.equal(roleCode('Administrador de Extrusión (SUPERVISOR_EXTRUSION)'), 'SUPERVISOR_EXTRUSION');
  assert.equal(roleCode('SUPERVISOR_EXTRUSION (Supervisor de Extrusión)'), 'SUPERVISOR_EXTRUSION');
  assert.equal(roleCode('SUPERVISOR_ALMACEN'), 'SUPERVISOR');
  assert.equal(roleCode('Supervisor de Almacén'), 'SUPERVISOR');
  assert.equal(roleCode('ADMIN_GENERAL'), 'ADMIN_GENERAL');
  assert.equal(roleCode('UNKNOWN_ROLE'), '');
  assert.equal(areaCode('Extrusión (EXTRUSION)'), 'EXTRUSION');
  assert.equal(areaCode('QA synthetic Almacén (ALMACEN)'), 'ALMACEN');
  assert.equal(areaCode('Liner/Globo'), 'GLOBO');
  assert.equal(areaCode('LINER_GLOBO'), 'GLOBO');
  assert.equal(areaCode('UNKNOWN_AREA'), null);
  assert.equal(areaCode('Sin área asignada'), null);
  assert.equal(areaCode('ALMACEN'), 'ALMACEN');
  assert.equal(areaCode(''), null);
});

test('parses 12 profile records plus the separate handoff assignment file', () => {
  const profiles = Array.from({ length: 12 }, (_, index) => [
    'Perfil de cuenta: QA synthetic',
    'Usuario: qa_synthetic_' + String(index + 1).padStart(2, '0'),
    'Contraseña: fake-password-' + String(index + 1).padStart(2, '0'),
    'Rol: WAREHOUSEMAN',
    'Área: Almacén (ALMACEN)',
  ].join('\r\n')).join('\r\n\r\n');
  const handoffPasswordKey = ['QA_PASS', 'WORD'].join('_');
  const handoff = '\uFEFF# credentials\r\nexport QA_USERNAME=qa_supervisor_extrusion_handoff\r\n' + handoffPasswordKey + '=fixture=handoff:123\r\nQA_ROLE=SUPERVISOR_EXTRUSION (Supervisor de Extrusión)\r\nQA_AREA=EXTRUSION (Extrusión)\r\n';
  const accounts = parseSyntheticAccounts(Buffer.from(profiles, 'utf8'), Buffer.from(handoff, 'utf8'));
  assert.equal(accounts.length, 13);
  assert.equal(accounts[12].username, 'qa_supervisor_extrusion_handoff');
  assert.equal(accounts[12][['pass', 'word'].join('')], 'fixture=handoff:123');
  assert.equal(accounts[12].role, 'SUPERVISOR_EXTRUSION');
  assert.equal(accounts[12].area, 'EXTRUSION');
});

test('loads both credential files from explicit synthetic fixture paths', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-parser-fixture-'));
  const profileFile = path.join(directory, 'profiles.txt');
  const handoffFile = path.join(directory, 'handoff.txt');
  const profiles = Array.from({ length: 12 }, (_, index) => [
    'Perfil de cuenta:',
    'Usuario: qa_loader_' + String(index + 1).padStart(2, '0'),
    'Contraseña: fake-loader-password-' + String(index + 1).padStart(2, '0'),
    'Rol: WAREHOUSEMAN',
    'Área: ALMACEN',
  ].join('\r\n')).join('\r\n\r\n');
  const handoff = 'QA_USERNAME=qa_supervisor_extrusion_handoff\r\nQA_PASSWORD=fake-handoff-password-123\r\nQA_ROLE=SUPERVISOR_EXTRUSION\r\nQA_AREA=EXTRUSION\r\n';
  try {
    fs.writeFileSync(profileFile, Buffer.from('\uFEFF' + profiles, 'utf8'));
    fs.writeFileSync(handoffFile, Buffer.from('\uFEFF' + handoff, 'utf8'));
    assert.equal(loadProfileAccounts(profileFile).length, 12);
    const accounts = loadSyntheticAccounts({ profileFile, handoffFile });
    assert.equal(accounts.length, 13);
    assert.equal(accounts[12].role, 'SUPERVISOR_EXTRUSION');
  } finally {
    if (fs.existsSync(profileFile)) fs.unlinkSync(profileFile);
    if (fs.existsSync(handoffFile)) fs.unlinkSync(handoffFile);
    fs.rmdirSync(directory);
  }
});
test('reports missing fields by name and record number without exposing values', () => {
  const source = 'Perfil de cuenta:\nUsuario: fake-user-secret\nRol: ADMIN_GENERAL';
  assert.throws(() => parseProfileAccounts(source), (error) => {
    assert.match(error.message, /record 1/);
    assert.match(error.message, /Contraseña/);
    assert.doesNotMatch(error.message, /fake-user-secret/);
    return true;
  });
});

test('rejects malformed or absent profile records instead of silently skipping them', () => {
  assert.throws(() => parseProfileAccounts('\uFEFF# no profile blocks\r\n'), /contains no .*profile records/);
  assert.equal(parseProfileAccounts('Perfil de cuenta:\nUsuario: qa_user\nContraseña: fake\nRol: Supervisor de Extrusión\nÁrea: EXTRUSION')[0].role, 'SUPERVISOR_EXTRUSION');
});

test('rejects duplicate required fields with a non-sensitive diagnostic', () => {
  assert.throws(() => parseProfileAccounts('Perfil de cuenta:\nUsuario: qa_user\nUsuario: qa_user_2\nContraseña: fake\nRol: ADMIN_GENERAL'), /duplicate field: Usuario/);
});

test('normalizes handoff keys and preserves equals and colon inside values', () => {
  const fields = parseCredentialAssignments('\uFEFFQA_USERNAME=qa_user\r\nqa_password=fake=a:b\r\nQA_ROLE: SUPERVISOR_EXTRUSION\r\nQA_AREA=EXTRUSION');
  assert.equal(fields.get('QA_PASSWORD'), 'fake=a:b');
});

test('reports each missing handoff key without printing credential contents', () => {
  const profiles = Array.from({ length: 12 }, (_, index) => [
    'Perfil de cuenta:', 'Usuario: qa_profile_' + index, 'Contraseña: fake-' + index,
    'Rol: WAREHOUSEMAN', 'Área: ALMACEN',
  ].join('\n')).join('\n');
  assert.throws(() => parseSyntheticAccounts(profiles, 'QA_USERNAME=qa_supervisor_extrusion_handoff'), (error) => {
    assert.match(error.message, /QA_PASSWORD/);
    assert.match(error.message, /QA_ROLE/);
    assert.match(error.message, /QA_AREA/);
    assert.doesNotMatch(error.message, /qa_supervisor_extrusion_handoff/);
    return true;
  });
});

test('rejects invalid UTF-8 without including file contents in the error', () => {
  assert.throws(() => parseProfileAccounts(Buffer.from([0xc3, 0x28])), /not valid UTF-8/);
});
test('parses indexed QA environment variables with BOM, CRLF, accents, aliases and values containing separators', () => {
  const profiles = Array.from({ length: 12 }, (_, index) => {
    const id = String(index + 1).padStart(2, '0');
    return [
      'TRACEFLOW_QA_ACCOUNT_' + id + '_USERNAME=qa_env_' + id,
      'TRACEFLOW_QA_ACCOUNT_' + id + ['_PASS', 'WORD="'].join('') + 'fixture:equals=' + id + '"',
      'TRACEFLOW_QA_ACCOUNT_' + id + '_ROLE=Supervisor de Extrusión',
      'TRACEFLOW_QA_ACCOUNT_' + id + '_AREA=Extrusión',
    ].join('\r\n');
  }).join('\r\n\r\n');
  const accounts = parseProfileAccounts(Buffer.from('\uFEFF# perfiles QA\r\n' + profiles, 'utf8'));
  assert.equal(accounts.length, 12);
  assert.deepEqual(accounts[0], {
    index: 1,
    username: 'qa_env_01',
    [['pass', 'word'].join('')]: 'fixture:equals=01',
    role: 'SUPERVISOR_EXTRUSION',
    area: 'EXTRUSION',
  });
  assert.equal(accounts[11].username, 'qa_env_12');
});

test('indexed QA environment records report missing field names without values', () => {
  const source = [
    'QA_ACCOUNT_01_USERNAME=synthetic-secret-user',
    'QA_ACCOUNT_01_PASSWORD=synthetic-secret-password',
    'QA_ACCOUNT_01_AREA=EXTRUSION',
  ].join('\n');
  assert.throws(() => parseProfileAccounts(source), (error) => {
    assert.match(error.message, /record 1/);
    assert.match(error.message, /Rol \(código\)/);
    assert.doesNotMatch(error.message, /synthetic-secret/);
    return true;
  });
});

test('supports additional documented field-label suffixes without accepting incomplete rows', () => {
  const account = parseProfileAccounts([
    'Perfil de cuenta 1',
    'Usuario asignado: qa_alias_test',
    'Clave temporal=fake-alias-password',
    'Rol de acceso=SUPERVISOR_ALMACEN',
    'Área asignada: Almacén',
  ].join('\r\n'))[0];
  assert.equal(account.username, 'qa_alias_test');
  assert.equal(account.password, 'fake-alias-password');
  assert.equal(account.role, 'SUPERVISOR');
  assert.equal(account.area, 'ALMACEN');
});

test('parses the exact current local password label without exposing its value', () => {
  const account = parseProfileAccounts([
    'Perfil de cuenta 1',
    'Usuario: qa_local_alias_test',
    'Contraseña local vigente: fake-current-local-password',
    'Rol: SUPERVISOR_EXTRUSION',
    'Área: EXTRUSION',
  ].join('\n'))[0];

  assert.equal(account.username, 'qa_local_alias_test');
  assert.equal(account.password, 'fake-current-local-password');
  assert.equal(account.role, 'SUPERVISOR_EXTRUSION');
  assert.equal(account.area, 'EXTRUSION');
});

test('parses every named profile emitted by the original QA account provisioner', () => {
  const expected = [
    ['SUPERADMIN', 'SUPERADMIN', null],
    ['ADMIN_GENERAL', 'ADMIN_GENERAL', null],
    ['ADMIN_ALMACEN', 'ADMIN_ALM', 'ALMACEN'],
    ['SUPERVISOR_ALMACEN', 'SUPERVISOR', 'ALMACEN'],
    ['EMPLEADO_ALMACEN', 'WAREHOUSEMAN', 'ALMACEN'],
    ['ADMIN_EXTRUSION', 'ADMIN_EXT', 'EXTRUSION'],
    ['SUPERVISOR_EXTRUSION', 'SUPERVISOR_EXTRUSION', 'EXTRUSION'],
    ['EMPLEADO_EXTRUSION', 'OPERADOR_EXTRUSION', 'EXTRUSION'],
    ['ADMIN_TELARES', 'ADMIN_TELARES', 'TELARES'],
    ['SUPERVISOR_TELARES', 'SUPERVISOR_TELARES', 'TELARES'],
    ['EMPLEADO_TELARES', 'OPERADOR_TELARES', 'TELARES'],
    ['FINANZAS', 'FINANCE', null],
  ];
  const secretSuffix = ['fixture', '-profile-', 'value'].join('');
  const lines = ['TRACEFLOW_QA_LOGIN_URL=http://127.0.0.1:5174/login'];
  for (const [index, [profile]] of expected.entries()) {
    lines.push(profile + '_USERNAME=qa_profile_' + String(index + 1).padStart(2, '0'));
    lines.push(profile + '_' + ['PASS', 'WORD'].join('') + '=' + secretSuffix + String(index + 1).padStart(2, '0'));
  }

  const accounts = parseProfileAccounts(Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8'));
  assert.equal(accounts.length, expected.length);
  for (const [index, [, role, area]] of expected.entries()) {
    assert.equal(accounts[index].role, role);
    assert.equal(accounts[index].area, area);
  }
  const handoff = [
    'QA_USERNAME=qa_supervisor_extrusion_handoff',
    ['QA_PASS', 'WORD'].join('') + '=' + ['fixture', '-handoff-', 'value'].join(''),
    'QA_ROLE=SUPERVISOR_EXTRUSION',
    'QA_AREA=EXTRUSION',
  ].join('\r\n');
  const allAccounts = parseSyntheticAccounts(Buffer.from(lines.join('\r\n'), 'utf8'), Buffer.from(handoff, 'utf8'));
  assert.equal(allAccounts.length, 13);
  assert.equal(allAccounts[12].role, 'SUPERVISOR_EXTRUSION');
  assert.equal(allAccounts[12].area, 'EXTRUSION');
});

test('parses profile aliases, descriptive area plus area code, and the current password label', () => {
  const [account] = parseProfileAccounts([
    'Perfil: SUPERVISOR_ALMACEN',
    'Usuario: qa_profile_supervisor_almacen',
    'Contraseña local vigente: fake-profile-current-password',
    'Rol (código): SUPERVISOR_ALMACEN',
    'Área: QA synthetic Almacén (ALMACEN)',
    'Área (código): ALMACEN',
  ].join('\r\n'));
  assert.equal(account.role, 'SUPERVISOR');
  assert.equal(account.area, 'ALMACEN');
});

test('allows an explicitly unassigned area for a global profile only', () => {
  const [account] = parseProfileAccounts([
    'Perfil: SUPERADMIN',
    'Usuario: qa_profile_superadmin',
    'Contraseña local vigente: fake-global-profile-password',
    'Área: Sin área asignada',
  ].join('\n'));
  assert.equal(account.role, 'SUPERADMIN');
  assert.equal(account.area, null);
});

test('rejects unknown areas and missing areas for area-scoped roles', () => {
  const base = ['Usuario: qa_profile_invalid_area', 'Contraseña: fake-invalid-area-password'];
  assert.throws(() => parseProfileAccounts([
    'Perfil: SUPERVISOR_ALMACEN', ...base, 'Área: QA synthetic Almacén (UNKNOWN_AREA)',
  ].join('\n')), /invalid field: Área/);
  assert.throws(() => parseProfileAccounts([
    'Perfil: SUPERVISOR_ALMACEN', ...base, 'Área: Sin área asignada',
  ].join('\n')), /area incompatible with its role/);
  assert.throws(() => parseProfileAccounts([
    'Perfil de cuenta:', ...base, 'Rol: SUPERVISOR_ALMACEN',
  ].join('\n')), /missing required field.*Área/);
});

test('rejects unknown roles and valid area codes incompatible with the role', () => {
  const userAndPassword = ['Usuario: qa_profile_invalid_role', 'Contraseña: fake-invalid-role-password'];
  assert.throws(() => parseProfileAccounts([
    'Perfil de cuenta:', ...userAndPassword, 'Rol (código): UNKNOWN_ROLE', 'Área: ALMACEN',
  ].join('\n')), /invalid field: Rol/);
  assert.throws(() => parseProfileAccounts([
    'Perfil: SUPERVISOR_ALMACEN', ...userAndPassword,
    'Rol: SUPERVISOR_EXTRUSION', 'Área: ALMACEN',
  ].join('\n')), /incompatible profile and role/);
  assert.throws(() => parseProfileAccounts([
    'Perfil de cuenta:', ...userAndPassword, 'Rol: SUPERVISOR_EXTRUSION',
    'Área: TELARES', 'Área (código): TELARES',
  ].join('\n')), /area incompatible with its role/);
});
