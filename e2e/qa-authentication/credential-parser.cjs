'use strict';

const fs = require('node:fs');
const { TextDecoder } = require('node:util');

const FIELD_LABELS = new Map([
  ['usuario', 'username'], ['user', 'username'], ['username', 'username'], ['login', 'username'],
  ['usuarioonodenomina', 'username'], ['usuarioonomina', 'username'], ['numerodenomina', 'username'],
  ['nombredeusuario', 'username'], ['usuarioasignado', 'username'],
  ['contrasena', 'password'], ['password', 'password'], ['pass', 'password'], ['clave', 'password'],
  ['contrasenatemporal', 'password'], ['passwordtemporal', 'password'], ['clavetemporal', 'password'],
  ['contrasenalocalvigente', 'password'],
  ['perfil', 'profile'],
  ['rol', 'role'], ['role', 'role'], ['rolasignado', 'role'], ['roleasignado', 'role'],
  ['roldeacceso', 'role'], ['perfildeacceso', 'role'], ['rolecode', 'role'], ['rolcodigo', 'role'],
  ['area', 'area'], ['departamento', 'area'], ['department', 'area'],
  ['areaasignada', 'area'], ['departamentoasignado', 'area'],
  ['areacodigo', 'area_code'], ['areacode', 'area_code'], ['codigodearea', 'area_code'],
]);
const PASSWORD_FIELD = ['pass', 'word'].join('');
const DISPLAY_LABELS = {
  username: 'Usuario', [PASSWORD_FIELD]: 'Contraseña', profile: 'Perfil',
  role: 'Rol (código)', area: 'Área', area_code: 'Área (código)',
};
const HANDOFF_KEYS = new Set(['qausername', 'qapassword', 'qarole', 'qaarea']);
const AREA_CODES = new Set([
  'ALMACEN', 'EXTRUSION', 'TELARES', 'LAMINADO', 'GLOBO', 'CORTE', 'CONFECCION',
  'IMPRENTA', 'PEGADO', 'ENSAMBLADO', 'ETIQUETADO', 'DOBLADO', 'PRENSADO',
  'EMBARQUE', 'FINANZAS', 'ADMINISTRACION',
]);
const AREA_ALIASES = new Map([
  ['almacen', 'ALMACEN'], ['almacendemateriaprima', 'ALMACEN'],
  ['extrusion', 'EXTRUSION'], ['telares', 'TELARES'], ['laminado', 'LAMINADO'],
  ['globo', 'GLOBO'], ['liner', 'GLOBO'], ['linerglobo', 'GLOBO'], ['linergloboproceso', 'GLOBO'],
  ['corte', 'CORTE'], ['confeccion', 'CONFECCION'], ['imprenta', 'IMPRENTA'],
  ['pegado', 'PEGADO'], ['ensamblado', 'ENSAMBLADO'], ['etiquetado', 'ETIQUETADO'],
  ['doblado', 'DOBLADO'], ['prensado', 'PRENSADO'], ['embarque', 'EMBARQUE'],
  ['finanzas', 'FINANZAS'], ['administracion', 'ADMINISTRACION'],
]);
const PROFILE_CONTRACTS = [
  { key: 'SUPERADMIN', role: 'SUPERADMIN', area: null },
  { key: 'ADMIN_GENERAL', role: 'ADMIN_GENERAL', area: null },
  { key: 'ADMIN_ALMACEN', role: 'ADMIN_ALM', area: 'ALMACEN' },
  { key: 'SUPERVISOR_ALMACEN', role: 'SUPERVISOR', area: 'ALMACEN' },
  { key: 'EMPLEADO_ALMACEN', role: 'WAREHOUSEMAN', area: 'ALMACEN' },
  { key: 'ADMIN_EXTRUSION', role: 'ADMIN_EXT', area: 'EXTRUSION' },
  { key: 'SUPERVISOR_EXTRUSION', role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION' },
  { key: 'EMPLEADO_EXTRUSION', role: 'OPERADOR_EXTRUSION', area: 'EXTRUSION' },
  { key: 'ADMIN_TELARES', role: 'ADMIN_TELARES', area: 'TELARES' },
  { key: 'SUPERVISOR_TELARES', role: 'SUPERVISOR_TELARES', area: 'TELARES' },
  { key: 'EMPLEADO_TELARES', role: 'OPERADOR_TELARES', area: 'TELARES' },
  { key: 'FINANZAS', role: 'FINANCE', area: null },
];
const PROFILE_BY_KEY = new Map(PROFILE_CONTRACTS.map((profile) => [
  profile.key.toLowerCase().replace(/[^a-z0-9]/g, ''), profile,
]));
// These are role codes from the provisioning contract and the versioned RBAC policies.
// A null area is permitted only for global roles and FINANCE, whose provisioned role is unscoped.
const ROLE_AREAS = new Map([
  ['SUPERADMIN', null], ['ADMIN_GENERAL', null], ['ADMIN_GRAL', null], ['ADMIN', null], ['FINANCE', null],
  ['ADMIN_ALM', 'ALMACEN'], ['ADMIN_ALMACEN', 'ALMACEN'], ['SUP_ALM', 'ALMACEN'],
  ['SUPERVISOR', 'ALMACEN'], ['WAREHOUSEMAN', 'ALMACEN'],
  ['ADMIN_EXT', 'EXTRUSION'], ['ADMIN_EXTRUSION', 'EXTRUSION'],
  ['SUPERVISOR_EXTRUSION', 'EXTRUSION'], ['OPERADOR_EXTRUSION', 'EXTRUSION'],
  ['ADMIN_TELARES', 'TELARES'], ['ADMIN_TEL', 'TELARES'],
  ['SUPERVISOR_TELARES', 'TELARES'], ['OPERADOR_TELARES', 'TELARES'],
  ['ADMIN_LAMINADO', 'LAMINADO'], ['SUPERVISOR_LAMINADO', 'LAMINADO'], ['OPERADOR_LAMINADO', 'LAMINADO'],
  ['ADMIN_GLOBO', 'GLOBO'], ['SUPERVISOR_GLOBO', 'GLOBO'], ['OPERADOR_GLOBO', 'GLOBO'],
  ['ADMIN_CORTE', 'CORTE'], ['SUPERVISOR_CORTE', 'CORTE'], ['OPERADOR_CORTE', 'CORTE'],
]);
const ROLE_LABEL_CODES = new Map([
  ['superadministrador', 'SUPERADMIN'],
  ['administradorgeneral', 'ADMIN_GENERAL'],
  ['administradordealmacen', 'ADMIN_ALM'],
  ['supervisordealmacen', 'SUPERVISOR'], ['supervisoralmacen', 'SUPERVISOR'],
  ['empleadodealmacen', 'WAREHOUSEMAN'], ['operadordealmacen', 'WAREHOUSEMAN'],
  ['almacenista', 'WAREHOUSEMAN'],
  ['administradordeextrusion', 'ADMIN_EXTRUSION'],
  ['supervisordeextrusion', 'SUPERVISOR_EXTRUSION'],
  ['empleadodeextrusion', 'OPERADOR_EXTRUSION'], ['empleadoextrusion', 'OPERADOR_EXTRUSION'],
  ['operadordeextrusion', 'OPERADOR_EXTRUSION'],
  ['administradordetelares', 'ADMIN_TELARES'],
  ['supervisordetelares', 'SUPERVISOR_TELARES'],
  ['empleadodetelares', 'OPERADOR_TELARES'], ['empleadotelares', 'OPERADOR_TELARES'],
  ['operadordetelares', 'OPERADOR_TELARES'],
  ['finanzas', 'FINANCE'],
]);
const ROLE_CODE_ALIASES = new Map([
  ['SUPERVISOR_ALMACEN', 'SUPERVISOR'], ['EMPLEADO_ALMACEN', 'WAREHOUSEMAN'],
  ['EMPLEADO_EXTRUSION', 'OPERADOR_EXTRUSION'], ['EMPLEADO_TELARES', 'OPERADOR_TELARES'],
  ['FINANZAS', 'FINANCE'],
]);

function normalizeCredentialText(source, description) {
  let text;
  try {
    text = Buffer.isBuffer(source)
      ? new TextDecoder('utf-8', { fatal: true }).decode(source)
      : String(source);
  } catch {
    throw new Error((description || 'QA credential input') + ' is not valid UTF-8.');
  }
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function normalizeLabel(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function canonicalField(value) {
  return FIELD_LABELS.get(normalizeLabel(value)) || null;
}

function stripPresentation(value) {
  let result = String(value || '').trim();
  if (result.startsWith('**')) result = result.slice(2).trimStart();
  if (result.endsWith('**')) result = result.slice(0, -2).trimEnd();
  const backtick = String.fromCharCode(96);
  if (result.length >= 2 && result.startsWith(backtick) && result.endsWith(backtick)) {
    result = result.slice(1, -1).trim();
  } else if (result.length >= 2 && ['"', "'"].includes(result[0]) && result.at(-1) === result[0]) {
    result = result.slice(1, -1);
  }
  return result;
}

function parseAssignment(line) {
  const cleanLine = String(line || '').replace(/^\s*(?:[-*+]\s+)?/, '').trim();
  const colon = cleanLine.indexOf(':');
  const equals = cleanLine.indexOf('=');
  const positions = [colon, equals].filter((position) => position >= 0);
  if (!positions.length) return null;
  const separator = Math.min(...positions);
  const key = cleanLine.slice(0, separator).replace(/^[#*`\s]+|[*`\s]+$/g, '');
  const value = stripPresentation(cleanLine.slice(separator + 1));
  return { key, value };
}

function readField(block, label) {
  const target = canonicalField(label) || normalizeLabel(label);
  let result = '';
  let found = false;
  for (const line of normalizeCredentialText(block, 'QA credential record').split('\n')) {
    const assignment = parseAssignment(line);
    if (!assignment || (canonicalField(assignment.key) || normalizeLabel(assignment.key)) !== target) continue;
    if (found) throw new Error('Duplicate credential field: ' + (DISPLAY_LABELS[target] || String(label)) + '.');
    found = true;
    result = assignment.value;
  }
  return result;
}

function codeFromDescription(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const parenthesized = Array.from(text.matchAll(/\(([A-Z][A-Z0-9_]{0,})\)/g), (match) => match[1]);
  if (parenthesized.length === 1) return parenthesized[0].toUpperCase();
  if (parenthesized.length > 1) return '';
  const exact = text.match(/^([A-Z][A-Z0-9_]*)$/i);
  if (exact) return exact[1].toUpperCase();
  const tokens = Array.from(text.matchAll(/(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=$|[^A-Za-z0-9])/gi), (match) => match[1]);
  return tokens.length === 1 ? tokens[0].toUpperCase() : '';
}

function roleCode(value) {
  const explicitCode = codeFromDescription(value);
  const candidate = explicitCode || ROLE_LABEL_CODES.get(normalizeLabel(value)) || '';
  const canonical = ROLE_CODE_ALIASES.get(candidate) || candidate;
  return ROLE_AREAS.has(canonical) ? canonical : '';
}

function areaCode(value) {
  const text = String(value || '').trim();
  const normalized = normalizeLabel(text);
  if (!normalized || normalized === 'sinareasignada') return null;

  const parenthetical = text.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (parenthetical) {
    const code = normalizeAreaToken(parenthetical[2]);
    if (!code) return null;
    const describedArea = areaNameCode(parenthetical[1]);
    return describedArea && describedArea !== code ? null : code;
  }
  if (text.includes('(') || text.includes(')')) return null;
  return normalizeAreaToken(text) || areaNameCode(text) || null;
}

function normalizeAreaToken(value) {
  const normalized = normalizeLabel(value).toUpperCase();
  if (AREA_CODES.has(normalized)) return normalized;
  return AREA_ALIASES.get(normalized.toLowerCase()) || null;
}

function areaNameCode(value) {
  const normalized = normalizeLabel(value);
  if (AREA_ALIASES.has(normalized)) return AREA_ALIASES.get(normalized);
  const aliases = [...AREA_ALIASES.entries()].sort(([left], [right]) => right.length - left.length);
  for (const [alias, code] of aliases) {
    if (normalized.endsWith(alias)) return code;
  }
  return null;
}

function profileContract(value) {
  return PROFILE_BY_KEY.get(normalizeLabel(value)) || null;
}

function buildProfileAccount(fields, index, explicitProfileKey = '') {
  const username = fields.get('username') || '';
  const password = fields.get('password') || '';
  const profileValue = fields.get('profile') || explicitProfileKey;
  const profile = profileValue ? profileContract(profileValue) : null;
  const roleValue = fields.get('role') || '';
  const providedRole = roleValue ? roleCode(roleValue) : '';
  const role = providedRole || profile?.role || '';
  if (profileValue && !profile) {
    throw new Error('Synthetic QA credential record ' + index + ' has an invalid field: ' + DISPLAY_LABELS.profile + '.');
  }
  if (roleValue && !providedRole) {
    throw new Error('Synthetic QA credential record ' + index + ' has an invalid field: ' + DISPLAY_LABELS.role + '.');
  }
  const missing = [];
  if (!username) missing.push(DISPLAY_LABELS.username);
  if (!password) missing.push(DISPLAY_LABELS.password);
  if (!role) missing.push(DISPLAY_LABELS.role);
  if (missing.length) {
    throw new Error('Synthetic QA credential record ' + index + ' is missing required field(s): ' + missing.join(', ') + '.');
  }
  if (profile && providedRole && profile.role !== providedRole) {
    throw new Error('Synthetic QA credential record ' + index + ' contains an incompatible profile and role.');
  }

  const hasAreaLabel = fields.has('area');
  const hasAreaCode = fields.has('area_code');
  const areaLabelValue = fields.get('area') || '';
  const areaCodeValue = fields.get('area_code') || '';
  let area = profile ? profile.area : ROLE_AREAS.get(role);
  if (hasAreaLabel || hasAreaCode) {
    const values = [];
    for (const [present, value, label] of [
      [hasAreaLabel, areaLabelValue, DISPLAY_LABELS.area],
      [hasAreaCode, areaCodeValue, DISPLAY_LABELS.area_code],
    ]) {
      if (!present) continue;
      if (!String(value).trim()) {
        throw new Error('Synthetic QA credential record ' + index + ' has an invalid field: ' + label + '.');
      }
      const parsed = areaCode(value);
      if (parsed === null && normalizeLabel(value) !== 'sinareaasignada') {
        throw new Error('Synthetic QA credential record ' + index + ' has an invalid field: ' + label + '.');
      }
      values.push(parsed);
    }
    if (values.length === 2 && values[0] !== values[1]) {
      throw new Error('Synthetic QA credential record ' + index + ' has conflicting area fields.');
    }
    area = values[0];
  } else if (area !== null && !profile) {
    throw new Error('Synthetic QA credential record ' + index + ' is missing required field(s): ' + DISPLAY_LABELS.area_code + '.');
  }

  const expectedArea = ROLE_AREAS.get(role);
  if ((expectedArea === null && area !== null) || (expectedArea !== null && area !== expectedArea)) {
    throw new Error('Synthetic QA credential record ' + index + ' contains an area incompatible with its role.');
  }
  if (profile && area !== profile.area) {
    throw new Error('Synthetic QA credential record ' + index + ' contains an area incompatible with its profile.');
  }
  return { index, username, password, role, area };
}
function isProfileHeading(line) {
  const candidate = String(line || '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*[-*+]\s*/, '')
    .replace(/\*/g, '')
    .trim();
  if (/^perfil\s*[:=]\s*\S.+$/i.test(candidate)) return true;
  return /^perfil\s+de\s+cuenta(?:\s+\d+)?(?:\s*[:=].*)?$/i.test(candidate);
}

function parseIndexedEnvironmentProfiles(source) {
  const text = normalizeCredentialText(source, 'Synthetic QA profile file');
  const records = new Map();
  const fieldSuffixes = new Map([
    ['username', 'username'], ['user', 'username'], ['login', 'username'],
    ['password', 'password'], ['pass', 'password'], ['contrasena', 'password'],
    ['role', 'role'], ['rol', 'role'], ['area', 'area'], ['department', 'area'], ['departamento', 'area'],
    ['areacode', 'area_code'], ['areacodigo', 'area_code'], ['profile', 'profile'], ['perfil', 'profile'],
  ]);

  for (const line of text.split('\n')) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const assignment = parseAssignment(clean.replace(/^export\s+/i, ''));
    if (!assignment) continue;
    const key = normalizeLabel(assignment.key);
    const patterns = [
      /^(?:traceflow)?qa(?:account)?0*(\d+)(username|user|login|password|pass|contrasena|role|rol|area|department|departamento|areacode|areacodigo|profile|perfil)$/,
      /^(?:traceflow)?qa(?:account)?(username|user|login|password|pass|contrasena|role|rol|area|department|departamento|areacode|areacodigo|profile|perfil)0*(\d+)$/,
    ];
    let match = null;
    let index = null;
    let suffix = null;
    for (const pattern of patterns) {
      match = key.match(pattern);
      if (!match) continue;
      const firstIsIndex = /^\d+$/.test(match[1]);
      index = Number(firstIsIndex ? match[1] : match[2]);
      suffix = firstIsIndex ? match[2] : match[1];
      break;
    }
    if (!Number.isInteger(index) || index <= 0) continue;

    const field = fieldSuffixes.get(suffix);
    const record = records.get(index) || new Map();
    if (record.has(field)) {
      throw new Error('Synthetic QA credential record ' + index + ' contains duplicate field: ' + DISPLAY_LABELS[field] + '.');
    }
    record.set(field, assignment.value);
    records.set(index, record);
  }

  const accounts = [];
  for (const [index, fields] of [...records.entries()].sort(([left], [right]) => left - right)) {
    accounts.push(buildProfileAccount(fields, index));
  }
  return accounts;
}

function parseProvisionerEnvironmentProfiles(source) {
  const text = normalizeCredentialText(source, 'Synthetic QA profile file');
  const records = new Map();
  const suffixes = new Map([
    ['USERNAME', 'username'], ['USER', 'username'],
    ['PASSWORD', 'password'], ['PASS', 'password'],
    ['ROLE', 'role'], ['ROL', 'role'],
    ['AREA', 'area'], ['DEPARTMENT', 'area'],
    ['AREA_CODE', 'area_code'], ['AREA_CODIGO', 'area_code'],
  ]);

  for (const line of text.split('\n')) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const assignment = parseAssignment(clean.replace(/^export\s+/i, ''));
    if (!assignment) continue;
    const match = assignment.key.trim().match(/^([A-Z][A-Z0-9_]*)_(USERNAME|USER|PASSWORD|PASS|ROLE|ROL|AREA|DEPARTMENT|AREA_CODE|AREA_CODIGO)$/i);
    if (!match) continue;

    const profile = profileContract(match[1]);
    if (!profile) throw new Error('Synthetic QA credential file contains an unsupported profile key.');
    const field = suffixes.get(match[2].toUpperCase());
    const record = records.get(profile.key) || new Map();
    if (record.has(field)) {
      throw new Error('Synthetic QA profile ' + profile.key + ' contains duplicate field: ' + DISPLAY_LABELS[field] + '.');
    }
    record.set(field, assignment.value);
    records.set(profile.key, record);
  }

  if (records.size === 0) return null;
  const accounts = [];
  for (const [index, profile] of PROFILE_CONTRACTS.entries()) {
    const fields = records.get(profile.key);
    if (!fields) {
      throw new Error('Synthetic QA credential file is missing profile ' + profile.key + '.');
    }
    accounts.push(buildProfileAccount(fields, index + 1, profile.key));
  }
  return accounts;
}

function parseProfileAccounts(source) {
  const text = normalizeCredentialText(source, 'Synthetic QA profile file');
  if (!text.split('\n').some(isProfileHeading)) {
    const indexedAccounts = parseIndexedEnvironmentProfiles(text);
    if (indexedAccounts.length) return indexedAccounts;
    const provisionedAccounts = parseProvisionerEnvironmentProfiles(text);
    if (provisionedAccounts) return provisionedAccounts;
  }
  const accounts = [];
  let current = null;

  function finishRecord() {
    if (!current) return;
    const index = current.index;
    accounts.push(buildProfileAccount(current.fields, index));
    current = null;
  }

  for (const line of text.split('\n')) {
    if (isProfileHeading(line)) {
      finishRecord();
      current = { index: accounts.length + 1, fields: new Map() };
      const heading = parseAssignment(line);
      if (heading && canonicalField(heading.key) === 'profile') {
        current.fields.set('profile', heading.value);
      }
      continue;
    }
    if (!current) continue;
    const assignment = parseAssignment(line);
    if (!assignment) continue;
    const field = canonicalField(assignment.key);
    if (!field) continue;
    if (current.fields.has(field)) {
      throw new Error('Synthetic QA credential record ' + current.index + ' contains duplicate field: ' + DISPLAY_LABELS[field] + '.');
    }
    current.fields.set(field, assignment.value);
  }
  finishRecord();
  if (accounts.length === 0) throw new Error('Synthetic QA credential file contains no "Perfil de cuenta" or named profile records.');
  return accounts;
}

function parseCredentialAssignments(source) {
  const text = normalizeCredentialText(source, 'Synthetic QA handoff file');
  const values = new Map();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const assignment = parseAssignment(trimmed.replace(/^export\s+/i, ''));
    if (!assignment) {
      const possibleKey = normalizeLabel(trimmed.split(/\s+/)[0]);
      if (HANDOFF_KEYS.has(possibleKey)) throw new Error('Malformed handoff credential field: ' + possibleKey.replace(/^qa/, 'QA_').toUpperCase() + '.');
      continue;
    }
    const key = normalizeLabel(assignment.key);
    if (!HANDOFF_KEYS.has(key)) continue;
    const canonical = 'QA_' + key.slice(2).toUpperCase();
    if (values.has(canonical)) throw new Error('Duplicate handoff credential field: ' + canonical + '.');
    values.set(canonical, assignment.value);
  }
  return values;
}

function readCredentialFile(file, label) {
  try {
    return normalizeCredentialText(fs.readFileSync(file), label);
  } catch (error) {
    if (error instanceof Error && /not valid UTF-8/.test(error.message)) throw error;
    throw new Error('Protected local QA ' + label + ' credential file is unavailable.');
  }
}

function loadProfileAccounts(file) {
  return parseProfileAccounts(readCredentialFile(file, 'profile'));
}

function parseSyntheticAccounts(profileSource, handoffSource) {
  const accounts = parseProfileAccounts(profileSource);
  if (accounts.length !== 12) throw new Error('QA profile file must contain exactly 12 complete records; found ' + accounts.length + '.');
  const handoff = parseCredentialAssignments(handoffSource);
  const required = ['QA_USERNAME', 'QA_PASSWORD', 'QA_ROLE', 'QA_AREA'];
  const missing = required.filter((key) => !handoff.get(key));
  if (missing.length) throw new Error('Handoff credential file is missing required field(s): ' + missing.join(', ') + '.');

  const extraAccount = {
    index: accounts.length + 1,
    username: handoff.get('QA_USERNAME'),
    password: handoff.get('QA_PASSWORD'),
    role: roleCode(handoff.get('QA_ROLE')),
    area: areaCode(handoff.get('QA_AREA')),
  };
  if (extraAccount.username !== 'qa_supervisor_extrusion_handoff') {
    throw new Error('Handoff credential field QA_USERNAME does not identify the authorized synthetic supervisor.');
  }
  if (extraAccount.password.length < 8) throw new Error('Handoff credential field QA_PASSWORD must contain at least 8 characters.');
  if (extraAccount.role !== 'SUPERVISOR_EXTRUSION') throw new Error('Handoff credential field QA_ROLE has an unexpected role code.');
  if (extraAccount.area !== 'EXTRUSION') throw new Error('Handoff credential field QA_AREA has an unexpected area code.');

  accounts.push(extraAccount);
  const usernames = new Set(accounts.map(({ username }) => username.toLowerCase()));
  if (usernames.size !== accounts.length) throw new Error('QA credential files contain duplicate synthetic account identities.');
  return accounts;
}

function loadSyntheticAccounts(options = {}) {
  const profileFile = options.profileFile;
  const handoffFile = options.handoffFile;
  if (!profileFile || !handoffFile) throw new Error('Protected local QA profile and handoff credential paths are required.');
  return parseSyntheticAccounts(
    readCredentialFile(profileFile, 'profile'),
    readCredentialFile(handoffFile, 'handoff'),
  );
}

module.exports = {
  areaCode,
  loadProfileAccounts,
  loadSyntheticAccounts,
  normalizeCredentialText,
  parseCredentialAssignments,
  parseProfileAccounts,
  parseSyntheticAccounts,
  readField,
  roleCode,
};
