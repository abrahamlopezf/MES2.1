'use strict';

const { QueryTypes, Transaction } = require('sequelize');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  IMPORT_ORDER,
  DEFERRED_ARRAY_REFERENCES,
  buildMasterDataInitializationManifest,
  remapMasterDataRow,
  remapDeferredArrayReference,
} = require('./masterDataInitializationPlan');
const { SAFE_TABLES, OPERATION_TABLES, hasTestOnlyMarker } = require('./exportMasterDataReadOnly');

const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
const error = (code, message) => Object.assign(new Error(message), { code });

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
}

function sourceKey(table, row, primaryKeys) {
  const columns = primaryKeys?.[table];
  if (!Array.isArray(columns) || !columns.length) throw error('MASTER_DATA_SOURCE_PRIMARY_KEY_MISSING', `La fuente no identifica la llave primaria de ${table}.`);
  const values = Object.fromEntries(columns.map((column) => [column, row[column]]));
  if (Object.values(values).some((value) => value === undefined || value === null)) {
    throw error('MASTER_DATA_SOURCE_KEY_INVALID', `La fila de ${table} no contiene su llave primaria completa.`);
  }
  return JSON.stringify(values);
}

function validateTargetIdentity(identity, expected) {
  const fields = ['database', 'username', 'owner', 'configuredHost', 'port', 'instanceId', 'projectId', 'identityDatabase'];
  const mismatches = fields.filter((field) => String(identity?.[field] ?? '') !== String(expected?.[field] ?? ''));
  if (mismatches.length || identity?.ssl !== true || identity?.isSuperuser || identity?.canCreateDatabase || identity?.canCreateRole || identity?.username === identity?.owner ||
      identity?.identityRowCount !== 1 || identity?.identityWritableByUser !== false) {
    throw error('MASTER_DATA_TARGET_IDENTITY_REJECTED', `Destino rechazado: no coincide la identidad efectiva (${[...mismatches, ...(identity?.ssl === true ? [] : ['ssl']), ...(identity?.isSuperuser ? ['superuser'] : []), ...(identity?.canCreateDatabase ? ['createdb'] : []), ...(identity?.canCreateRole ? ['createrole'] : []), ...(identity?.username === identity?.owner ? ['owner-role'] : []), ...(identity?.identityRowCount === 1 ? [] : ['persistent-identity-row']), ...(identity?.identityWritableByUser === false ? [] : ['persistent-identity-acl'])].join(', ')}).`);
  }
  return {
    database: identity.database,
    username: identity.username,
    owner: identity.owner,
    configuredHost: identity.configuredHost,
    serverAddress: identity.serverAddress,
    port: Number(identity.port),
    instanceId: identity.instanceId,
    projectId: identity.projectId,
    identityDatabase: identity.identityDatabase,
    ssl: identity.ssl,
  };
}

function buildLoadPlan(exportDocument) {
  const manifest = buildMasterDataInitializationManifest(exportDocument);
  const { primaryKeys = {}, foreignKeys = [] } = exportDocument.snapshot.schema;
  const approvedRoleCodes = exportDocument.initializationApproval?.approvedRoleCodes;
  if (!Array.isArray(approvedRoleCodes) || !approvedRoleCodes.length || new Set(approvedRoleCodes).size !== approvedRoleCodes.length) {
    throw error('MASTER_DATA_ROLE_ALLOWLIST_REQUIRED', 'La carga necesita la lista aprobada de roles de Producción; no se copiarán todos los roles de una fuente.');
  }
  const approvedRoles = new Set(approvedRoleCodes.map((code) => String(code).trim().toUpperCase()));
  const sourceRoleCodes = exportDocument.snapshot.masterData.roles.map((role) => String(role.code || '').trim().toUpperCase());
  if (sourceRoleCodes.some((code) => !code || !approvedRoles.has(code)) ||
      approvedRoleCodes.some((code) => !sourceRoleCodes.includes(String(code).trim().toUpperCase()))) {
    throw error('MASTER_DATA_ROLE_ALLOWLIST_MISMATCH', 'Las filas de roles fuente no coinciden exactamente con la lista aprobada para Producción.');
  }
  for (const table of IMPORT_ORDER) {
    if (!Array.isArray(primaryKeys[table]) || primaryKeys[table].length !== 1 || primaryKeys[table][0] !== 'id') {
      throw error('MASTER_DATA_SOURCE_PRIMARY_KEY_UNSUPPORTED', `${table} debe tener una llave primaria id; no se insertará usando IDs fuente.`);
    }
  }
  const imported = new Set(IMPORT_ORDER);
  const internalForeignKeys = foreignKeys.filter((relation) => imported.has(relation.source_table) && imported.has(relation.target_table));
  const equivalentCompositeReferences = [];
  const unsupported = internalForeignKeys.filter((relation) => {
    if (relation.target_column === 'id') return false;
    const sourceCanonical = internalForeignKeys.find((candidate) => candidate.source_table === relation.source_table &&
      candidate.source_column === relation.source_column && candidate.target_column === 'id');
    const targetCanonical = internalForeignKeys.find((candidate) => candidate.source_table === relation.target_table &&
      candidate.source_column === relation.target_column && candidate.target_table === sourceCanonical?.target_table && candidate.target_column === 'id');
    if (sourceCanonical && targetCanonical) {
      equivalentCompositeReferences.push({ relation, canonicalTarget: sourceCanonical.target_table });
      return false;
    }
    return true;
  });
  if (unsupported.length) throw error('MASTER_DATA_FOREIGN_KEY_UNSUPPORTED', 'La fuente contiene relaciones que no apuntan a IDs remapeables.');
  const seen = new Map();
  for (const table of IMPORT_ORDER) {
    for (const row of exportDocument.snapshot.masterData[table]) {
      const key = sourceKey(table, row, primaryKeys);
      if (seen.has(`${table}:${key}`)) throw error('MASTER_DATA_SOURCE_KEY_DUPLICATE', `Llave repetida en ${table}.`);
      seen.set(`${table}:${key}`, true);
      if (hasTestOnlyMarker(row)) throw error('MASTER_DATA_TEST_ONLY_PRESENT', `La fuente ${table} contiene datos TEST_ONLY.`);
    }
  }
  const seenFkKeys = new Set();
  const uniqueIdForeignKeys = internalForeignKeys.filter((relation) => {
    if (relation.target_column !== 'id') return false;
    const key = `${relation.source_table}.${relation.source_column}->${relation.target_table}.${relation.target_column}`;
    if (seenFkKeys.has(key)) return false;
    seenFkKeys.add(key);
    return true;
  });
  return {
    manifest,
    primaryKeys,
    foreignKeys: uniqueIdForeignKeys,
    verifiedCompositeReferences: equivalentCompositeReferences,
  };
}

async function queryCount(sequelize, table, transaction) {
  const rows = await sequelize.query(`SELECT COUNT(*)::bigint AS count FROM public.${quote(table)}`, { transaction, type: QueryTypes.SELECT });
  return Number(rows[0]?.count || 0);
}

function createSequelizeAdapter(sequelize) {
  const bindQuery = (sql, bind, transaction) => sequelize.query(sql, { bind, transaction, type: QueryTypes.SELECT });
  const jsonColumns = new Set();
  const serializeValue = (table, column, value) => (
    jsonColumns.has(`${table}.${column}`) && value !== null && value !== undefined
      ? JSON.stringify(value)
      : value
  );
  return {
    transaction: (fn, options) => sequelize.transaction(options, fn),
    async lock(transaction) {
      await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:master-data:initialization'))", { transaction });
    },
    async identity(transaction) {
      const dialectOpts = sequelize.options?.dialectOptions || sequelize.config?.dialectOptions || {};
      const tlsOptions = dialectOpts.ssl;
      // Neon terminates client TLS at its proxy, so pg_stat_ssl can be false
      // on the compute connection even when the PostgreSQL client verified the
      // Neon certificate and hostname successfully. Sequelize parses ?sslmode=verify-full
      // into dialectOptions.sslmode = 'verify-full' with dialectOptions.ssl = {} (strict TLS).
      const clientTlsVerified = tlsOptions === true
        || (tlsOptions?.require === true && tlsOptions?.rejectUnauthorized === true)
        || (dialectOpts.sslmode === 'verify-full' && tlsOptions !== false && tlsOptions?.rejectUnauthorized !== false);
      const rows = await sequelize.query(`
        SELECT current_database() AS database, current_user AS username,
          inet_server_addr()::text AS server_address, inet_server_port() AS port,
          pg_get_userbyid(d.datdba) AS owner, r.rolsuper AS is_superuser,
          r.rolcreatedb AS can_create_database, r.rolcreaterole AS can_create_role,
          (SELECT instance_id::text FROM public.traceflow_instance_identity WHERE singleton_id = 1) AS instance_id,
          (SELECT project_id FROM public.traceflow_instance_identity WHERE singleton_id = 1) AS project_id,
          (SELECT database_name FROM public.traceflow_instance_identity WHERE singleton_id = 1) AS identity_database,
          (SELECT COUNT(*)::int FROM public.traceflow_instance_identity) AS identity_row_count,
          (has_table_privilege(current_user, 'public.traceflow_instance_identity', 'INSERT') OR
            has_table_privilege(current_user, 'public.traceflow_instance_identity', 'UPDATE') OR
            has_table_privilege(current_user, 'public.traceflow_instance_identity', 'DELETE') OR
            has_table_privilege(current_user, 'public.traceflow_instance_identity', 'TRUNCATE')) AS identity_writable_by_user,
          (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS server_side_ssl
        FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
        WHERE d.datname = current_database()
      `, { transaction, type: QueryTypes.SELECT });
      return {
        database: rows[0]?.database,
        username: rows[0]?.username,
        serverAddress: rows[0]?.server_address,
        port: rows[0]?.port,
        owner: rows[0]?.owner,
        isSuperuser: rows[0]?.is_superuser === true,
        canCreateDatabase: rows[0]?.can_create_database === true,
        canCreateRole: rows[0]?.can_create_role === true,
        instanceId: rows[0]?.instance_id,
        projectId: rows[0]?.project_id,
        identityDatabase: rows[0]?.identity_database,
        identityRowCount: Number(rows[0]?.identity_row_count || 0),
        identityWritableByUser: rows[0]?.identity_writable_by_user === true,
        configuredHost: sequelize.config?.host,
        ssl: clientTlsVerified,
        serverSideSsl: rows[0]?.server_side_ssl === true,
      };
    },
    async schema(transaction) {
      const rows = await sequelize.query(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public'`, { transaction, type: QueryTypes.SELECT });
      const columns = new Map();
      for (const row of rows) {
        const set = columns.get(row.table_name) || new Set();
        set.add(row.column_name);
        columns.set(row.table_name, set);
        if (row.data_type === 'json' || row.data_type === 'jsonb') {
          jsonColumns.add(`${row.table_name}.${row.column_name}`);
        }
      }
      const foreignKeys = await sequelize.query(`
        SELECT source.relname AS source_table, source_column.attname AS source_column,
          target.relname AS target_table, target_column.attname AS target_column
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class source ON source.oid=c.conrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid=source.relnamespace
        JOIN pg_catalog.pg_class target ON target.oid=c.confrelid
        CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY sk(attnum, position)
        CROSS JOIN LATERAL unnest(c.confkey) WITH ORDINALITY tk(attnum, position)
        JOIN pg_catalog.pg_attribute source_column ON source_column.attrelid=source.oid AND source_column.attnum=sk.attnum
        JOIN pg_catalog.pg_attribute target_column ON target_column.attrelid=target.oid AND target_column.attnum=tk.attnum AND tk.position=sk.position
        WHERE c.contype='f' AND ns.nspname='public'
      `, { transaction, type: QueryTypes.SELECT });
      const primaryKeys = await sequelize.query(`
        SELECT relation.relname AS table_name, attribute.attname AS column_name
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class relation ON relation.oid=c.conrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid=relation.relnamespace
        CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY key_column(attnum, position)
        JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid=relation.oid AND attribute.attnum=key_column.attnum
        WHERE c.contype='p' AND ns.nspname='public' ORDER BY relation.relname, key_column.position
      `, { transaction, type: QueryTypes.SELECT });
      const primaryKeysByTable = new Map();
      for (const item of primaryKeys) {
        const key = primaryKeysByTable.get(item.table_name) || [];
        key.push(item.column_name);
        primaryKeysByTable.set(item.table_name, key);
      }
      return { columns, foreignKeys, primaryKeys: primaryKeysByTable };
    },
    async batch(sourceHash, transaction, { forUpdate = true } = {}) {
      const lockClause = forUpdate ? ' FOR UPDATE' : '';
      const rows = await bindQuery(`SELECT * FROM public.master_data_initialization_batches WHERE source_sha256=$1${lockClause}`, [sourceHash], transaction);
      return rows[0] || null;
    },
    async mappingCount(sourceHash, transaction) {
      const rows = await bindQuery('SELECT source_table, COUNT(*)::integer AS count FROM public.master_data_initialization_mappings WHERE source_sha256=$1 GROUP BY source_table', [sourceHash], transaction);
      return Object.fromEntries(rows.map((row) => [row.source_table, Number(row.count)]));
    },
    async operationCounts(transaction) {
      const counts = {};
      const existingRes = await sequelize.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`, { transaction, type: QueryTypes.SELECT });
      const existing = new Set(existingRes.map((r) => r.table_name));
      for (const table of OPERATION_TABLES) {
        if (table === 'process_runs' && !existing.has(table)) { counts[table] = 0; continue; }
        counts[table] = await queryCount(sequelize, table, transaction);
      }
      return counts;
    },
    async tableCounts(transaction) {
      const counts = {};
      for (const table of IMPORT_ORDER) counts[table] = await queryCount(sequelize, table, transaction);
      return counts;
    },
    async insertBatch({ sourceHash, target, sourceProfile, counts }, transaction) {
      await bindQuery(`INSERT INTO public.master_data_initialization_batches
        (source_sha256,target_database,target_instance_id,source_profile,table_row_counts,status)
        VALUES ($1,$2,$3,$4,$5::jsonb,'IN_PROGRESS') RETURNING source_sha256`,
      [sourceHash, target.database, target.instanceId, sourceProfile, JSON.stringify(counts)], transaction);
    },
    async insertRow(table, values, transaction) {
      const columns = Object.keys(values);
      if (!columns.length || columns.some((column) => !SAFE_TABLES[table]?.includes(column) || column === 'id')) {
        throw error('MASTER_DATA_ROW_COLUMN_REJECTED', `La fila ${table} tiene columnas fuera del contrato exportable.`);
      }
      const params = columns.map((_, index) => `$${index + 1}`).join(',');
      const rows = await bindQuery(`INSERT INTO public.${quote(table)} (${columns.map(quote).join(',')}) VALUES (${params}) RETURNING "id"`, columns.map((column) => serializeValue(table, column, values[column])), transaction);
      if (!Number.isInteger(Number(rows[0]?.id)) || Number(rows[0].id) <= 0) throw error('MASTER_DATA_TARGET_ID_MISSING', `No se generó ID destino para ${table}.`);
      return Number(rows[0].id);
    },
    async updateRow(table, targetId, values, transaction) {
      const columns = Object.keys(values);
      if (columns.some((column) => !SAFE_TABLES[table]?.includes(column) || column === 'id')) throw error('MASTER_DATA_ROW_COLUMN_REJECTED', `La relación diferida de ${table} viola el contrato.`);
      const assignments = columns.map((column, index) => `${quote(column)}=$${index + 1}`).join(',');
      await bindQuery(`UPDATE public.${quote(table)} SET ${assignments} WHERE "id"=$${columns.length + 1}`, [...columns.map((column) => serializeValue(table, column, values[column])), targetId], transaction);
    },
    async insertMapping(sourceHash, table, key, targetId, transaction) {
      await bindQuery('INSERT INTO public.master_data_initialization_mappings (source_sha256,source_table,source_key,target_id) VALUES ($1,$2,$3,$4)', [sourceHash, table, key, targetId], transaction);
    },
    async completeBatch(sourceHash, transaction) {
      await bindQuery("UPDATE public.master_data_initialization_batches SET status='COMPLETE', completed_at=NOW() WHERE source_sha256=$1 AND status='IN_PROGRESS'", [sourceHash], transaction);
    },
  };
}

async function runMasterDataInitialization({ adapter, sequelize, exportDocument, sourceSha256, expectedTarget, dryRun = true }) {
  if (!adapter && !sequelize) throw new TypeError('Se requiere sequelize o un adapter transaccional.');
  const db = adapter || createSequelizeAdapter(sequelize);
  const manifestPlan = buildLoadPlan(exportDocument);
  if (!/^[A-F0-9]{64}$/i.test(String(sourceSha256 || ''))) throw error('MASTER_DATA_SOURCE_HASH_INVALID', 'La exportación requiere SHA-256 válido.');
  const targetExpected = { ...expectedTarget };
  if (expectedTarget?.host !== undefined && targetExpected.configuredHost === undefined) targetExpected.configuredHost = expectedTarget.host;

  return db.transaction(async (transaction) => {
    await db.lock?.(transaction);
    const identity = validateTargetIdentity(await db.identity(transaction), targetExpected);
    const schemaResult = await db.schema(transaction);
    const schema = schemaResult?.columns || schemaResult;
    const hasLedger = schema.has('master_data_initialization_batches') && schema.has('master_data_initialization_mappings');
    const prior = hasLedger ? await db.batch?.(sourceSha256, transaction, { forUpdate: !dryRun }) : null;
    if (prior) {
      const mappingCounts = await db.mappingCount(sourceSha256, transaction);
      const storedCounts = typeof prior.table_row_counts === 'string'
        ? JSON.parse(prior.table_row_counts)
        : prior.table_row_counts;
      if (prior.status !== 'COMPLETE' || prior.target_database !== identity.database || prior.target_instance_id !== identity.instanceId ||
          !storedCounts || IMPORT_ORDER.some((table) => (
            Number(mappingCounts[table] || 0) !== manifestPlan.manifest.tableRowCounts[table] ||
            Number(storedCounts[table] || 0) !== manifestPlan.manifest.tableRowCounts[table]
          ))) {
        throw error('MASTER_DATA_PRIOR_BATCH_INCONSISTENT', 'El registro de inicialización previo está incompleto o vinculado a otro destino.');
      }
      return { status: 'ALREADY_APPLIED', dryRun: Boolean(dryRun), sourceSha256, target: identity, rows: manifestPlan.manifest.tableRowCounts };
    }

    const missing = [];
    for (const [table, columns] of Object.entries(SAFE_TABLES)) {
      if (!schema.has(table)) missing.push(`${table}.*`);
      else for (const column of columns) if (!schema.get(table).has(column)) missing.push(`${table}.${column}`);
    }
    for (const table of OPERATION_TABLES) if (table !== 'process_runs' && !schema.has(table)) missing.push(`${table}.*`);
    const targetPrimaryKeys = schemaResult?.primaryKeys;
    if (targetPrimaryKeys) {
      for (const table of IMPORT_ORDER) {
        const key = targetPrimaryKeys instanceof Map ? targetPrimaryKeys.get(table) : targetPrimaryKeys[table];
        if (JSON.stringify(key || []) !== '["id"]') missing.push(`${table}.[primary-key id]`);
      }
    }
    const targetForeignKeys = schemaResult?.foreignKeys;
    const unenforcedForeignKeys = [];
    if (Array.isArray(targetForeignKeys)) {
      const targetRelations = new Set(targetForeignKeys.map((relation) => `${relation.source_table}.${relation.source_column}->${relation.target_table}.${relation.target_column}`));
      for (const relation of manifestPlan.foreignKeys) {
        if (!SAFE_TABLES[relation.source_table]?.includes(relation.source_column)) continue;
        const key = `${relation.source_table}.${relation.source_column}->${relation.target_table}.${relation.target_column}`;
        if (!schema.get(relation.source_table)?.has(relation.source_column) || !schema.get(relation.target_table)?.has(relation.target_column)) {
          missing.push(`${key}`);
        } else if (!targetRelations.has(key)) {
          unenforcedForeignKeys.push(key);
        }
      }
    }
    if (missing.length) throw error('MASTER_DATA_TARGET_SCHEMA_INCOMPLETE', `Destino sin contrato completo: ${missing.slice(0, 8).join(', ')}.`);

    const operationCounts = await db.operationCounts(transaction);
    if (OPERATION_TABLES.some((table) => Number(operationCounts[table]) !== 0)) throw error('MASTER_DATA_TARGET_HAS_OPERATIONS', 'El destino contiene operaciones; se requiere una base de Producción limpia.');
    const tableCounts = await db.tableCounts(transaction);
    if (IMPORT_ORDER.some((table) => Number(tableCounts[table]) !== 0)) throw error('MASTER_DATA_TARGET_NOT_CLEAN', 'El destino ya contiene Master Data; no se ejecutó ninguna escritura.');
    if (dryRun) return { status: 'DRY_RUN_READY', dryRun: true, sourceSha256, target: identity, rows: manifestPlan.manifest.tableRowCounts, operationCounts };

    if (!hasLedger || !db.insertBatch || !db.insertMapping || !db.completeBatch) throw error('MASTER_DATA_LEDGER_UNAVAILABLE', 'Falta la migración del ledger transaccional; no se escribió Master Data.');
    await db.insertBatch({ sourceHash: sourceSha256, target: identity, sourceProfile: exportDocument.sourceProfile, counts: manifestPlan.manifest.tableRowCounts }, transaction);

    const idMaps = new Map(IMPORT_ORDER.map((table) => [table, new Map()]));
    const deferred = [];
    const primaryKeys = manifestPlan.primaryKeys;
    for (const table of IMPORT_ORDER) {
      for (const sourceRow of exportDocument.snapshot.masterData[table]) {
        const selfKeys = manifestPlan.foreignKeys.filter((relation) => relation.source_table === table && relation.target_table === table && sourceRow[relation.source_column] != null);
        const deferredSelf = selfKeys.map((relation) => ({ ...relation, sourceId: sourceRow.id, sourceValue: sourceRow[relation.source_column] }));
        const rowForInsert = { ...sourceRow };
        for (const relation of selfKeys) delete rowForInsert[relation.source_column];
        const remapped = remapMasterDataRow(table, rowForInsert, idMaps, manifestPlan.foreignKeys.filter((relation) => !(relation.source_table === table && relation.target_table === table)));
        const targetId = await db.insertRow(table, remapped.values, transaction);
        idMaps.get(table).set(String(sourceRow.id), targetId);
        await db.insertMapping(sourceSha256, table, sourceKey(table, sourceRow, primaryKeys), targetId, transaction);
        for (const reference of remapped.deferredReferences) deferred.push({ table, sourceId: sourceRow.id, targetId, reference });
        for (const relation of deferredSelf) deferred.push({ table, sourceId: sourceRow.id, targetId, reference: { ...relation, self: true } });
      }
    }

    for (const item of deferred) {
      if (item.reference.self) {
        const mapped = idMaps.get(item.table).get(String(item.reference.sourceValue));
        if (mapped == null) throw error('MASTER_DATA_REFERENCE_REMAP_MISSING', `No se remapeó la relación propia ${item.table}.${item.reference.source_column}.`);
        await db.updateRow(item.table, item.targetId, { [item.reference.source_column]: mapped }, transaction);
      } else {
        const values = remapDeferredArrayReference(item.reference, idMaps);
        const field = item.reference.field;
        await db.updateRow(item.table, item.targetId, { [field]: values }, transaction);
      }
    }
    await db.completeBatch(sourceSha256, transaction);
    return { status: 'APPLIED', dryRun: false, sourceSha256, target: identity, rows: manifestPlan.manifest.tableRowCounts };
  }, { isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE, readOnly: Boolean(dryRun) });
}

function readExportFile(filePath, privateRoot, repoRoot) {
  if (!filePath) throw error('MASTER_DATA_EXPORT_PATH_REJECTED', 'Se requiere la ruta privada de la exportación.');
  const absolute = path.resolve(filePath);
  const relative = path.relative(privateRoot, absolute);
  const repoRelative = path.relative(repoRoot, absolute);
  if (!filePath || !path.isAbsolute(filePath) || relative.startsWith('..') || path.isAbsolute(relative) ||
      (!repoRelative.startsWith('..') && !path.isAbsolute(repoRelative)) || !fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) {
    throw error('MASTER_DATA_EXPORT_PATH_REJECTED', 'La exportación debe ser un archivo regular, privado y fuera del repositorio.');
  }
  const bytes = fs.readFileSync(absolute);
  return { document: JSON.parse(bytes.toString('utf8')), sourceSha256: sha256(bytes) };
}

function parseArgs(argv) {
  const result = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--input') result.input = argv[++index];
    else if (argv[index] === '--apply') result.apply = true;
    else if (argv[index] === '--approval-ref') result.approvalRef = argv[++index];
    else if (argv[index] === '--help') result.help = true;
    else throw new Error(`Argumento no reconocido: ${argv[index]}`);
  }
  return result;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write('Uso: APP_ENV=production node src/scripts/masterDataInitializationRunner.js --input <JSON privado> [--apply --approval-ref <referencia>]\nSin --apply solo realiza preflight y dry-run; nunca se importan operaciones ni usuarios.\n');
    return;
  }
  if (!process.env.LOCALAPPDATA) throw error('MASTER_DATA_PRIVATE_ROOT_REQUIRED', 'LOCALAPPDATA es obligatorio para la exportación privada.');
  const repoRoot = path.resolve(__dirname, '../../..');
  const privateRoot = path.resolve(process.env.LOCALAPPDATA, 'TraceFlow');
  const { document, sourceSha256 } = readExportFile(args.input, privateRoot, repoRoot);

  require('../config/env');
  const guards = require('../config/dbGuard');
  const config = guards.validateAndResolveDbConfig(process.env);
  if (config.appEnv !== 'production' || !config.isRemoteEnv) throw error('MASTER_DATA_PRODUCTION_TARGET_REQUIRED', 'El cargador productivo requiere APP_ENV=production explícito.');
  const expectedRemote = guards.assertExpectedRemoteDatabaseTarget(process.env);
  const rawRuntimeUrl = process.env.DATABASE_URL;
  const runtimeUrl = new URL(rawRuntimeUrl);
  const runtimeUsername = decodeURIComponent(runtimeUrl.username);
  const migratorUsername = process.env.MIGRATOR_DATABASE_URL ? decodeURIComponent(new URL(process.env.MIGRATOR_DATABASE_URL).username) : '';
  let expectedUsername = runtimeUsername;

  if (args.apply) {
    const approval = String(process.env.MASTER_DATA_INITIALIZATION_APPROVAL_REF || '');
    if (!args.approvalRef || args.approvalRef !== approval || process.env.MASTER_DATA_INITIALIZATION_APPLY_ENABLED !== 'true' ||
        process.env.MASTER_DATA_INITIALIZATION_PRODUCTION_APPROVED !== 'true') {
      throw error('MASTER_DATA_PRODUCTION_APPROVAL_REQUIRED', 'La escritura productiva requiere la referencia y los interruptores de aprobación del propietario.');
    }
    const importRawUrl = String(process.env.MASTER_DATA_IMPORT_DATABASE_URL || '');
    const importTarget = guards.parseDatabaseUrlSafe(importRawUrl, 'MASTER_DATA_IMPORT_DATABASE_URL');
    const importUsername = importRawUrl ? decodeURIComponent(new URL(importRawUrl).username) : '';
    const expectedImportUsername = String(process.env.MASTER_DATA_IMPORT_EXPECTED_USER || '');
    if (!importTarget || importTarget.hostname !== expectedRemote.host || importTarget.database !== expectedRemote.database ||
        importTarget.hostname.includes('-pooler.') || !expectedImportUsername || importUsername !== expectedImportUsername ||
        importUsername === runtimeUsername || (migratorUsername && importUsername === migratorUsername)) {
      throw error('MASTER_DATA_IMPORT_ROLE_REJECTED', 'El rol de carga debe ser dedicado y apuntar directamente a la misma base productiva.');
    }
    guards.requireVerifyFull(importTarget, 'MASTER_DATA_IMPORT_DATABASE_URL');
    process.env.DATABASE_URL = importRawUrl;
    expectedUsername = expectedImportUsername;
  }

  const requiredTarget = {
    database: String(process.env.MASTER_DATA_TARGET_DATABASE || expectedRemote.database),
    host: String(process.env.MASTER_DATA_TARGET_HOST || expectedRemote.host),
    port: Number(process.env.MASTER_DATA_TARGET_PORT || expectedRemote.port),
    username: expectedUsername,
    owner: String(process.env.MASTER_DATA_TARGET_OWNER || ''),
    instanceId: String(process.env.MASTER_DATA_TARGET_INSTANCE_ID || process.env.TRACEFLOW_INSTANCE_ID || ''),
    projectId: String(process.env.MASTER_DATA_TARGET_PROJECT_ID || process.env.TRACEFLOW_PROJECT_ID || ''),
    identityDatabase: String(process.env.MASTER_DATA_TARGET_DATABASE || expectedRemote.database),
  };
  if (!requiredTarget.owner || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requiredTarget.instanceId)) {
    throw error('MASTER_DATA_TARGET_ATTESTATION_REQUIRED', 'Falta el owner o el instance_id autorizado del destino; se detuvo antes de conectar.');
  }
  const { sequelize } = require('../config/database');
  try {
    await sequelize.authenticate();
    const result = await runMasterDataInitialization({
      sequelize,
      exportDocument: document,
      sourceSha256,
      expectedTarget: requiredTarget,
      dryRun: !args.apply,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await sequelize.close();
  }
}

if (require.main === module) {
  main().catch((failure) => {
    process.stderr.write(`Inicialización detenida [${failure.code || failure.name || 'ERROR'}]; no compartir configuración sensible.\n`);
    process.exitCode = 1;
  });
}

module.exports = { sha256, sourceKey, validateTargetIdentity, buildLoadPlan, createSequelizeAdapter, runMasterDataInitialization, readExportFile, parseArgs, main };
