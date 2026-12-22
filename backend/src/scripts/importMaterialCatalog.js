'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const importerVersion = require('../../package.json').version;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex').toUpperCase();
}

function classifyOutcome(conflicts, executionError) {
  if (executionError) return { outcome: 'transaction_error', exitCode: 3 };
  if (conflicts.length) return { outcome: 'validation_conflicts', exitCode: 2 };
  return { outcome: 'success', exitCode: 0 };
}

function parseArgs(argv) {
  const result = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') result.apply = true;
    else if (['--input', '--report', '--approval-ref'].includes(argv[i])) result[argv[i].slice(2)] = argv[++i];
    else if (argv[i] === '--help') result.help = true;
    else throw new Error(`Argumento no reconocido: ${argv[i]}`);
  }
  return result;
}

const help = `Uso:
  node src/scripts/importMaterialCatalog.js --input <JSON privado> --report <JSON privado>
  node src/scripts/importMaterialCatalog.js --input <JSON privado> --report <JSON privado> --apply --approval-ref <referencia>

El JSON debe ser un arreglo normalizado (articleCode, name, familyCode aprobado para altas, y relaciones opcionales exactas).
La localidad de origen se asigna a default_location_id sólo cuando resuelve a una referencia activa única exacta; esa sugerencia no crea existencias ni movimientos de inventario. Los materiales conservan cada nombre literal; una referencia global compartida de artículo usa el código como etiqueta neutra cuando varias filas tienen nombres distintos.
Una aplicación productiva usa una credencial de carga separada de runtime y migrador.
`;

function requirePrivatePath(filePath, label, repoRoot, mustExist, privateRoot) {
  if (!filePath || !path.isAbsolute(filePath)) throw new Error(`${label} debe ser una ruta absoluta privada.`);
  const resolved = path.resolve(filePath);
  const relative = path.relative(repoRoot, resolved);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error(`${label} debe permanecer fuera del repositorio.`);
  const privateRelative = path.relative(privateRoot, resolved);
  if (!privateRoot || privateRelative.startsWith('..') || path.isAbsolute(privateRelative)) throw new Error(`${label} debe permanecer bajo LOCALAPPDATA\\TraceFlow.`);
  if (mustExist && !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) throw new Error(`${label} no existe o no es un archivo.`);
  return resolved;
}

function prepareProductionImportConnection(env, profile, guards, approvalRef) {
  if (profile.appEnv !== 'production') throw new Error('Las escrituras de importación solo se permiten en Producción con aprobación expresa.');
  if (!approvalRef || approvalRef !== env.CATALOG_IMPORT_APPROVAL_REF || env.CATALOG_IMPORT_APPLY_ENABLED !== 'true' || env.CATALOG_IMPORT_PRODUCTION_APPROVED !== 'true') {
    throw new Error('La aplicación productiva requiere habilitación y referencias de aprobación coincidentes.');
  }
  const expected = guards.assertExpectedRemoteDatabaseTarget(env);
  const rawImportUrl = String(env.CATALOG_IMPORT_DATABASE_URL || '');
  const importTarget = guards.parseDatabaseUrlSafe(rawImportUrl, 'CATALOG_IMPORT_DATABASE_URL');
  const importUser = rawImportUrl ? new URL(rawImportUrl).username : '';
  const expectedImportUser = String(env.CATALOG_IMPORT_EXPECTED_USER || '');
  const normalizedProjectHost = (hostname) => String(hostname || '').toLowerCase().replace(/-pooler(?=\.)/, '');
  if (!importTarget || importTarget.hostname.includes('-pooler.') || normalizedProjectHost(importTarget.hostname) !== expected.host || importTarget.database !== expected.database) {
    throw new Error('CATALOG_IMPORT_DATABASE_URL debe apuntar directamente al mismo proyecto/base productivos, sin pooler.');
  }
  const runtimeUser = new URL(env.DATABASE_URL).username;
  const migratorUser = env.MIGRATOR_DATABASE_URL ? new URL(env.MIGRATOR_DATABASE_URL).username : '';
  if (!importUser || !expectedImportUser || importUser !== expectedImportUser || importUser === runtimeUser || (migratorUser && importUser === migratorUser)) {
    throw new Error('El rol de importación debe estar identificado y ser distinto de runtime y migrador.');
  }
  env.DATABASE_URL = rawImportUrl;
  guards.assertExpectedRemoteDatabaseTarget(env);
  return expectedImportUser;
}

async function verifyProductionImportPrivileges(sequelize) {
  const [result] = await sequelize.query(`
    SELECT current_user AS username,
      has_database_privilege(current_user, current_database(), 'CREATE') AS database_create,
      has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create,
      EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> (SELECT oid FROM pg_roles WHERE rolname = current_user) AND pg_has_role(current_user, m.roleid, 'MEMBER')) AS has_role_memberships,
      EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('materials', 'material_codes')
          AND (has_table_privilege(current_user, c.oid, 'INSERT') OR has_table_privilege(current_user, c.oid, 'UPDATE')
            OR has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE'))
      ) AS writes_outside_catalog,
      has_table_privilege(current_user, 'public.material_families', 'SELECT') AS families_select,
      has_table_privilege(current_user, 'public.material_codes', 'SELECT') AS codes_select,
      has_table_privilege(current_user, 'public.material_codes', 'INSERT') AS codes_insert,
      has_table_privilege(current_user, 'public.material_codes', 'UPDATE') AS codes_update,
      has_table_privilege(current_user, 'public.material_codes', 'DELETE') AS codes_delete,
      has_table_privilege(current_user, 'public.material_codes', 'TRUNCATE') AS codes_truncate,
      has_table_privilege(current_user, 'public.materials', 'SELECT') AS materials_select,
      has_table_privilege(current_user, 'public.materials', 'INSERT') AS materials_insert,
      has_table_privilege(current_user, 'public.materials', 'UPDATE') AS materials_update,
      has_table_privilege(current_user, 'public.materials', 'DELETE') AS materials_delete,
      has_table_privilege(current_user, 'public.materials', 'TRUNCATE') AS materials_truncate,
      has_table_privilege(current_user, 'public.material_brands', 'SELECT') AS brands_select,
      has_table_privilege(current_user, 'public.material_types', 'SELECT') AS types_select,
      has_table_privilege(current_user, 'public.material_units', 'SELECT') AS units_select,
      has_table_privilege(current_user, 'public.material_locations', 'SELECT') AS locations_select,
      has_sequence_privilege(current_user, pg_get_serial_sequence('public.material_codes', 'id'), 'USAGE') AS codes_sequence_usage,
      has_sequence_privilege(current_user, pg_get_serial_sequence('public.materials', 'id'), 'USAGE') AS materials_sequence_usage
  `);
  const privileges = result?.[0] || {};
  const required = [
    'families_select', 'codes_select', 'codes_insert', 'materials_select', 'materials_insert', 'materials_update',
    'brands_select', 'types_select', 'units_select', 'locations_select', 'codes_sequence_usage', 'materials_sequence_usage',
  ];
  const forbidden = ['database_create', 'schema_create', 'has_role_memberships', 'writes_outside_catalog', 'codes_update', 'codes_delete', 'codes_truncate', 'materials_delete', 'materials_truncate'];
  const missing = required.filter((name) => privileges[name] !== true);
  const excessive = forbidden.filter((name) => privileges[name] !== false);
  if (missing.length || excessive.length) throw new Error(`Privilegios de importación insuficientes o excesivos; requeridos faltantes=${missing.length}, excesivos=${excessive.length}.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write(help); return; }
  const repoRoot = path.resolve(__dirname, '../../..');
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA es obligatorio para mantener el catálogo fuera del repositorio.');
  const privateRoot = path.resolve(process.env.LOCALAPPDATA, 'TraceFlow');
  const inputPath = requirePrivatePath(args.input, 'El archivo de entrada', repoRoot, true, privateRoot);
  const reportPath = requirePrivatePath(args.report, 'El reporte', repoRoot, false, privateRoot);
  if (path.extname(inputPath).toLowerCase() !== '.json' || path.extname(reportPath).toLowerCase() !== '.json') {
    throw new Error('La entrada y el reporte deben ser JSON; no se infiere una familia desde el Excel de inventarios.');
  }
  const inputBuffer = fs.readFileSync(inputPath);
  const inputSha256 = sha256(inputBuffer);
  const rows = JSON.parse(inputBuffer.toString('utf8'));
  if (!Array.isArray(rows)) throw new Error('La raíz del JSON de entrada debe ser un arreglo.');

  require('../config/env');
  const guards = require('../config/dbGuard');
  const profile = guards.validateAndResolveDbConfig(process.env);
  if (profile.isRemoteEnv) guards.assertExpectedRemoteDatabaseTarget(process.env);
  else guards.assertLocalDatabaseOnly(process.env);

  let expectedImportUser = null;
  if (args.apply) {
    expectedImportUser = prepareProductionImportConnection(process.env, profile, guards, args['approval-ref']);
  }

  const db = require('../database/models');
  await db.sequelize.authenticate();
  const identity = await guards.verifyPostgresConnectionIdentity(db.sequelize, profile);
  if (expectedImportUser && identity.usr !== expectedImportUser) throw new Error('El rol conectado no coincide con CATALOG_IMPORT_EXPECTED_USER.');
  if (expectedImportUser) await verifyProductionImportPrivileges(db.sequelize);
  const { Transaction } = require('sequelize');
  const { runCatalogImport } = require('../modules/materials/catalog-import/catalogImport.service');
  let snapshotSha256 = null;
  let snapshotCounts = null;
  const repository = {
    readOnly: (fn) => db.sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ }, async (transaction) => {
      await db.sequelize.query('SET TRANSACTION READ ONLY', { transaction });
      return fn(transaction);
    }),
    transaction: (fn) => db.sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE }, fn),
    lock: (transaction) => db.sequelize.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:master-data:material-catalog-import'))", { transaction }),
    snapshot: async (transaction) => {
      const options = { transaction, paranoid: false };
      const [families, materialCodes, brands, types, units, locations, materialRows] = await Promise.all([
        db.MaterialFamily.findAll(options), db.MaterialCode.findAll(options), db.MaterialBrand.findAll(options),
        db.MaterialType.findAll(options), db.MaterialUnit.findAll({ transaction }), db.Location.findAll(options),
        db.Material.findAll({ ...options, include: [
          { model: db.MaterialFamily, as: 'family', attributes: ['code'], required: false, paranoid: false },
          { model: db.MaterialCode, as: 'material_code', attributes: ['code'], required: false, paranoid: false },
        ] }),
      ]);
      const plain = (rows) => rows.map((record) => record.get({ plain: true }));
      const snapshot = {
        families: plain(families), materialCodes: plain(materialCodes), brands: plain(brands),
        types: plain(types), units: plain(units), locations: plain(locations),
        materials: plain(materialRows).map((item) => ({
          ...item, familyCode: item.family?.code, articleCode: item.material_code?.code,
          materialCodeId: item.material_code_id,
        })),
      };
      snapshotSha256 = sha256(Buffer.from(JSON.stringify(snapshot), 'utf8'));
      snapshotCounts = Object.fromEntries(Object.entries(snapshot).map(([name, rows]) => [name, rows.length]));
      return snapshot;
    },
    createMaterialCode: (data, transaction) => db.MaterialCode.create(data, { transaction }),
    createMaterial: (data, transaction) => db.Material.create(data, { transaction }),
    updateMaterial: async (id, patch, transaction) => {
      const material = await db.Material.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!material) throw new Error(`El material ${id} dejó de existir antes de actualizarse.`);
      await material.update(patch, { transaction });
    },
  };

  let result;
  let executionError = null;
  try {
    result = await runCatalogImport(rows, repository, { apply: args.apply });
  } catch (error) {
    if (error?.name === 'CatalogImportConflictError' && error.plan) {
      result = { ...error.plan, applied: false };
    } else {
      executionError = error;
      result = {
        items: [], warnings: [], conflicts: [],
        counts: { create: 0, update: 0, unchanged: 0, warnings: 0, conflicts: 0 },
        applied: false,
      };
    }
  }
  const classified = classifyOutcome(result.conflicts, executionError);
  const output = {
    reportVersion: 2,
    generatedAt: new Date().toISOString(),
    mode: args.apply ? 'applied' : 'dry-run',
    outcome: classified.outcome,
    exitCode: classified.exitCode,
    appEnv: profile.appEnv,
    target: { host: profile.host, database: profile.name },
    identity,
    importer: {
      version: importerVersion,
      scriptSha256: sha256(fs.readFileSync(__filename)),
    },
    input: { sha256: inputSha256, bytes: inputBuffer.length, rowCount: rows.length },
    snapshot: { sha256: snapshotSha256, counts: snapshotCounts, serialization: 'SHA-256 de UTF-8(JSON.stringify(snapshot Sequelize))' },
    counts: result.counts,
    conflicts: result.conflicts,
    warnings: result.warnings,
    items: result.items,
    applied: Boolean(result.applied),
    ...(executionError ? { transactionError: { name: executionError.name, message: 'Transacción fallida; el resultado de COMMIT debe verificarse antes de reintentar.' } } : {}),
  };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ mode: output.mode, outcome: output.outcome, exitCode: output.exitCode, counts: output.counts, reportPath, applied: output.applied })}\n`);
  await db.sequelize.close();
  process.exitCode = classified.exitCode;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, requirePrivatePath, prepareProductionImportConnection, verifyProductionImportPrivileges, sha256, classifyOutcome };
