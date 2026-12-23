'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');
const {
  FINGERPRINT_VERSION,
  MASTER_DATA_TABLES,
  HISTORICAL_BASELINE_REFERENCE,
  assertExpectedMasterTables,
  assertRequiredFingerprintColumns,
  compareFingerprints,
  buildCandidateFingerprintReport,
} = require('../master-data-fingerprint');

const TARGET = Object.freeze({
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  runtime: 'traceflow_test_disposable_app',
  migrator: 'traceflow_test_disposable_migrator',
  profile: 'industrial-disposable',
  marker: 'traceflow-qa-industrial-disposable-v1',
  allowedAreaNames: ['Almacén', 'QA TEST_ONLY Almacén'],
});
const AUTHORIZED_QA_TARGETS = Object.freeze([
  Object.freeze({
    database: 'sistema_enterprise_test_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtime: 'traceflow_test_disposable_app',
    migrator: 'traceflow_test_disposable_migrator',
  }),
  Object.freeze({
    database: TARGET.database,
    host: TARGET.host,
    port: TARGET.port,
    runtime: TARGET.runtime,
    migrator: TARGET.migrator,
  }),
]);
const HBA_POLICY_ATTESTATION_FILE = path.join(__dirname, 'hba-policy-attestation.20261214.json');
const BASELINE_GLOBAL = '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d';
const BASELINE_FILE_SHA = '7dc2cdb1977036295ccfdf6895fa81fa920f42b8af40af040f8eeb3aa993c361';
const MUTABLE_RBAC_TABLES = new Set(['role_permissions']);
const ALLOWED_PERMISSION_CODES = ['inventory.receive', 'qr.generate', 'qr.create'];
const HASH = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function requiredEnv(name, rawEnv = process.env) {
  const value = rawEnv[name];
  if (!value || !String(value).trim()) throw new Error(`Missing required protected environment variable: ${name}`);
  return String(value).trim();
}

function connectionConfig(rawEnv = process.env) {
  if (requiredEnv('APP_ENV', rawEnv) !== 'test' || requiredEnv('DB_TEST_PROFILE', rawEnv) !== TARGET.profile ||
      requiredEnv('DB_TEST_NAME', rawEnv) !== TARGET.database || requiredEnv('DB_TEST_HOST', rawEnv) !== TARGET.host ||
      Number(requiredEnv('DB_TEST_PORT', rawEnv)) !== TARGET.port || requiredEnv('DB_TEST_USER', rawEnv) !== TARGET.runtime ||
      requiredEnv('TRACEFLOW_DISPOSABLE_MIGRATOR_USER', rawEnv) !== TARGET.migrator) {
    throw new Error('QA industrial target configuration does not match the authorized disposable instance.');
  }
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requiredEnv('DB_TEST_INSTANCE_ID', rawEnv))) {
    throw new Error('Disposable QA instance UUID is invalid.');
  }
  return {
    host: TARGET.host,
    port: TARGET.port,
    database: TARGET.database,
    user: TARGET.migrator,
    password: requiredEnv('TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD', rawEnv),
    ssl: false,
    connectionTimeoutMillis: 5000,
    application_name: 'traceflow-qa-industrial-admin',
  };
}

async function openTargetConnection(rawEnv = process.env) {
  const client = new Client(connectionConfig(rawEnv));
  try {
    await client.connect();
    return client;
  } catch (error) {
    if (client._connected) await client.end().catch(() => {});
    throw error;
  }
}

function loadBaseline() {
  const root = process.env.LOCALAPPDATA;
  if (!root) throw new Error('LOCALAPPDATA is required for the private QA industrial baseline.');
  const file = path.join(root, 'TraceFlow', 'qa-industrial', 'master-data-baseline.json');
  const bytes = fs.readFileSync(file);
  if (HASH(bytes.toString('utf8')) !== BASELINE_FILE_SHA) throw new Error('Private QA industrial baseline file SHA-256 mismatch.');
  const baseline = JSON.parse(bytes.toString('utf8'));
  if (baseline.fingerprintVersion !== 2 || baseline.database !== TARGET.database || baseline.masterTablesEvaluated !== 30 ||
      baseline.totalMasterRows !== 187 || baseline.globalMasterDataSha256 !== BASELINE_GLOBAL || baseline.tables?.length !== 30) {
    throw new Error('Private QA industrial baseline metadata does not match its pinned contract.');
  }
  return baseline;
}

function compareFingerprint(actual, baseline, { allowRbacDelta = false } = {}) {
  if (actual.fingerprintVersion !== baseline.fingerprintVersion || actual.masterTablesEvaluated !== 30) return ['fingerprint version/table count differs'];
  const differences = [];
  for (const expected of baseline.tables) {
    const current = actual.tables.find((item) => item.table === expected.table);
    if (!current) { differences.push(`missing ${expected.table}`); continue; }
    if (current.sha256 !== expected.sha256 || current.rowCount !== expected.rowCount) {
      if (!(allowRbacDelta && MUTABLE_RBAC_TABLES.has(expected.table))) differences.push(`changed ${expected.table}`);
    }
  }
  if (!allowRbacDelta && (actual.totalMasterRows !== baseline.totalMasterRows || actual.globalMasterDataSha256 !== baseline.globalMasterDataSha256)) {
    differences.push('global fingerprint differs');
  }
  if (allowRbacDelta) {
    const before = new Map(baseline.tables.map((item) => [item.table, item]));
    const after = new Map(actual.tables.map((item) => [item.table, item]));
    for (const item of actual.tables) {
      const prior = before.get(item.table);
      if (prior && !MUTABLE_RBAC_TABLES.has(item.table) && (prior.rowCount !== item.rowCount || prior.sha256 !== item.sha256)) {
        differences.push(`protected client Master Data changed: ${item.table}`);
      }
    }
    if (before.size !== after.size) differences.push('fingerprint table set changed');
  }
  return differences;
}

function candidateArtifactPayloadHash(report) {
  const payload = { ...report };
  delete payload.artifactSeal;
  return HASH(JSON.stringify(payload));
}

function assertCandidateFingerprintPinned(liveCandidate, report, baseline, baselineFileSha256) {
  if (!report) {
    const error = new Error('The protected v3 transition candidate artifact is missing.');
    error.code = 'CANDIDATE_ARTIFACT_MISSING';
    throw error;
  }
  if (report.artifactSeal?.algorithm !== 'sha256' ||
      report.artifactSeal.payloadSha256 !== candidateArtifactPayloadHash(report)) {
    const error = new Error('The protected v3 transition candidate artifact seal is invalid.');
    error.code = 'CANDIDATE_ARTIFACT_SEAL_MISMATCH';
    throw error;
  }
  if (baselineFileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      report.fingerprintContract?.baselineVersion !== 2 || report.fingerprintContract?.candidateVersion !== FINGERPRINT_VERSION ||
      report.historicalBaselineVerification?.matches !== true || report.historicalBaselineVerification?.baselineFileSha256 !== baselineFileSha256 ||
      report.historicalBaselineVerification?.originalGlobalSha256 !== BASELINE_GLOBAL ||
      report.historicalBaselineVerification?.observedGlobalSha256 !== BASELINE_GLOBAL ||
      report.historicalBaselineVerification?.originalTotalMasterRows !== 187 ||
      report.historicalBaselineVerification?.observedTotalMasterRows !== 187 ||
      report.historicalBaselineVerification?.comparison?.changedTablesCount !== 0 ||
      report.historicalBaselineVerification?.comparison?.totalMasterRowsMatch !== true ||
      report.candidateEligible !== true ||
      report.targetVerification?.database !== TARGET.database || report.targetVerification?.host !== TARGET.host ||
      Number(report.targetVerification?.port) !== TARGET.port || report.targetVerification?.marker !== TARGET.marker ||
      report.targetVerification?.identityAclHbaAndGuardsVerified !== true || report.targetVerification?.readOnlyTransaction !== true) {
    const error = new Error('The protected v3 transition candidate does not match the pinned historical/target contract.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }

  const baselineTables = new Map(baseline.tables.map((table) => [table.table, table]));
  const historicalTables = report.historicalBaselineVerification.tables || [];
  if (historicalTables.length !== baseline.tables.length || historicalTables.some((table) => {
    const expected = baselineTables.get(table.table);
    return !expected || table.rowCount !== expected.rowCount || table.originalSha256 !== expected.sha256 ||
      table.observedSha256 !== expected.sha256 || JSON.stringify(table.columnsVerified) !== JSON.stringify(expected.protectedColumns);
  })) {
    const error = new Error('The candidate artifact does not verify the exact historical baseline columns and hashes.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }

  const candidateTables = report.candidateFingerprint?.tables || [];
  if (candidateTables.length !== MASTER_DATA_TABLES.length || candidateTables.some((table, index) =>
    table.table !== MASTER_DATA_TABLES[index].table ||
    JSON.stringify(table.protectedColumns) !== JSON.stringify(MASTER_DATA_TABLES[index].immutableCols))) {
    const error = new Error('The candidate artifact columns differ from the complete v3 contract.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  const expectedTransition = buildCandidateFingerprintReport(baseline, report.candidateFingerprint, {
    comparison: { identical: true }, observed: { tables: [] },
  }, baselineFileSha256);
  if (JSON.stringify(expectedTransition.fingerprintContract.contractDifferences) !==
      JSON.stringify(report.fingerprintContract.contractDifferences)) {
    const error = new Error('The candidate artifact contract differences do not match the pinned transition.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }

  const candidate = report.candidateFingerprint;
  if (candidate.fingerprintVersion !== FINGERPRINT_VERSION || candidate.database !== TARGET.database ||
      candidate.host !== TARGET.host || Number(candidate.port) !== TARGET.port) {
    const error = new Error('The candidate fingerprint is not bound to the authorized industrial target.');
    error.code = 'CANDIDATE_ARTIFACT_TARGET_MISMATCH';
    throw error;
  }
  const stale = compareFingerprint(liveCandidate, candidate);
  if (stale.length) {
    const error = new Error(`The live v3 fingerprint differs from the sealed candidate: ${stale.join('; ')}.`);
    error.code = 'CANDIDATE_ARTIFACT_STALE';
    error.differences = stale;
    throw error;
  }
  return { candidateFingerprint: candidate.globalMasterDataSha256, candidateArtifact: report };
}

function loadCandidateFingerprintArtifact(baseline) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    const error = new Error('LOCALAPPDATA is required for the protected v3 candidate artifact.');
    error.code = 'PROTECTED_DIRECTORY_UNAVAILABLE';
    throw error;
  }
  const directory = path.join(localAppData, 'TraceFlow', 'qa-industrial');
  const baselinePath = path.join(directory, 'master-data-baseline.json');
  const candidatePath = path.join(directory, 'master-data-transition-v3.candidate.json');
  const baselineBytes = fs.readFileSync(baselinePath);
  const baselineFileSha256 = crypto.createHash('sha256').update(baselineBytes).digest('hex');
  if (baselineFileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256) {
    const error = new Error('Pinned historical baseline file SHA-256 changed.');
    error.code = 'HISTORICAL_BASELINE_FILE_MISMATCH';
    throw error;
  }
  const diskBaseline = JSON.parse(baselineBytes.toString('utf8'));
  const baselineDifferences = compareFingerprint(diskBaseline, baseline);
  if (baselineDifferences.length || diskBaseline.totalMasterRows !== baseline.totalMasterRows ||
      diskBaseline.database !== TARGET.database) {
    const error = new Error('In-memory baseline differs from the pinned historical file.');
    error.code = 'HISTORICAL_BASELINE_METADATA_MISMATCH';
    throw error;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
  } catch (cause) {
    const error = new Error(cause.code === 'ENOENT'
      ? 'The protected v3 transition candidate artifact is missing.'
      : 'The protected v3 transition candidate artifact could not be read.');
    error.code = cause.code === 'ENOENT' ? 'CANDIDATE_ARTIFACT_MISSING' : 'CANDIDATE_ARTIFACT_INVALID';
    throw error;
  }
  return { report, baselineFileSha256 };
}

function quoteIdentifier(identifier) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(identifier))) {
    const error = new Error(`Unsafe identifier in fingerprint contract: ${identifier}.`);
    error.code = 'MASTER_DATA_IDENTIFIER_INVALID';
    throw error;
  }
  return `"${identifier}"`;
}

async function listPublicTables(client) {
  const result = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  const existing = new Set(result.rows.map((row) => row.table_name));
  assertExpectedMasterTables(existing, MASTER_DATA_TABLES);
  return existing;
}

async function readColumns(client, table) {
  const result = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
    [table]
  );
  return new Set(result.rows.map((row) => row.column_name));
}

async function fingerprintWithContract(client, { version, tableContracts }) {
  const existing = await listPublicTables(client);
  const tables = [];
  for (const contract of tableContracts) {
    if (!existing.has(contract.table)) {
      const error = new Error(`Required master table missing: ${contract.table}.`);
      error.code = 'MASTER_DATA_TABLES_MISSING';
      error.missingTables = [contract.table];
      throw error;
    }
    const actualColumns = await readColumns(client, contract.table);
    assertRequiredFingerprintColumns(contract, actualColumns);
    const orderedColumns = contract.orderBy.split(',').map((column) => column.trim());
    const selectedColumns = contract.immutableCols;
    const sql = `SELECT ${selectedColumns.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(contract.table)} ORDER BY ${orderedColumns.map((column) => `${quoteIdentifier(column)} ASC`).join(', ')}`;
    const result = await client.query(sql);
    const canonicalRows = result.rows.map((row) => {
      const orderedRow = {};
      for (const column of selectedColumns) {
        const value = row[column];
        orderedRow[column] = value instanceof Date ? value.toISOString() : value;
      }
      return orderedRow;
    });
    tables.push({
      table: contract.table,
      category: contract.category,
      exists: true,
      rowCount: result.rowCount,
      protectedColumns: [...selectedColumns],
      sha256: HASH(JSON.stringify(canonicalRows)),
    });
  }
  const globalMasterDataSha256 = HASH(JSON.stringify(tables.map(({ table, rowCount, sha256 }) => ({ table, rowCount, sha256 }))));
  return {
    fingerprintVersion: version,
    database: TARGET.database,
    host: TARGET.host,
    port: TARGET.port,
    masterTablesEvaluated: tables.length,
    totalMasterRows: tables.reduce((sum, table) => sum + table.rowCount, 0),
    globalMasterDataSha256,
    tables,
  };
}

async function fingerprintHistoricalV2(client, baseline) {
  if (!baseline || baseline.fingerprintVersion !== 2 || !Array.isArray(baseline.tables) || baseline.tables.length !== 30) {
    const error = new Error('Pinned historical v2 baseline metadata is required.');
    error.code = 'HISTORICAL_BASELINE_INVALID';
    throw error;
  }
  const definitions = new Map(MASTER_DATA_TABLES.map((definition) => [definition.table, definition]));
  const seen = new Set();
  const tableContracts = baseline.tables.map((table) => {
    const definition = definitions.get(table.table);
    if (!definition || seen.has(table.table) || !Array.isArray(table.protectedColumns) || table.protectedColumns.length === 0) {
      const error = new Error(`Historical v2 baseline contract is invalid for ${table.table}.`);
      error.code = 'HISTORICAL_BASELINE_INVALID';
      throw error;
    }
    seen.add(table.table);
    return { ...definition, immutableCols: table.protectedColumns };
  });
  const missing = MASTER_DATA_TABLES.map(({ table }) => table).filter((table) => !seen.has(table));
  if (missing.length) {
    const error = new Error(`Historical v2 baseline omits required tables: ${missing.join(', ')}.`);
    error.code = 'HISTORICAL_BASELINE_INVALID';
    throw error;
  }
  return fingerprintWithContract(client, { version: 2, tableContracts });
}

async function fingerprintCandidateV3(client) {
  return fingerprintWithContract(client, { version: FINGERPRINT_VERSION, tableContracts: MASTER_DATA_TABLES });
}

async function fingerprint(client, baseline) {
  return baseline ? fingerprintHistoricalV2(client, baseline) : fingerprintCandidateV3(client);
}

function classifyConnectionFailure(error) {
  const message = String(error?.message || '');
  if (error?.code === '28000' && /(?:no pg_hba\.conf entry|pg_hba\.conf rejects connection|pg_hba\.conf rechaza la conexi[oó\uFFFD]n)/i.test(message)) return 'hba-rejected';
  if (error?.code === '42501' && /permission denied for database/i.test(message)) return 'acl-rejected';
  if (error?.code === '55000' && /(?:database .* is not currently accepting connections|(?:base de datos|base) .* (?:no acepta|no está aceptando|no permite) conexiones)/i.test(message)) return 'database-disabled';
  return 'connection-failed-unclassified';
}

async function tryConnectionHandshake({ database, role, password }) {
  const probe = new Client({
    host: TARGET.host,
    port: TARGET.port,
    database,
    user: role,
    password,
    ssl: false,
    connectionTimeoutMillis: 5000,
    application_name: 'traceflow-qa-isolation-handshake',
  });
  try {
    await probe.connect();
    await probe.end();
    return { connected: true, classification: 'connected' };
  } catch (error) {
    if (probe._connected) await probe.end().catch(() => {});
    return { connected: false, classification: classifyConnectionFailure(error), code: error.code || 'UNKNOWN' };
  }
}

function validateHbaPolicyAttestation(attestation) {
  const failures = [];
  const expectedRoles = [TARGET.runtime, TARGET.migrator].sort();
  if (attestation?.format !== 'traceflow-industrial-hba-policy-attestation' || attestation?.version !== 1 ||
      attestation?.attestedByOwner !== true || attestation?.effectivePolicy !== 'ONLY_TWO_AUTHORIZED_QA_DATABASES_ALLOWED' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(String(attestation?.verifiedOn || '')) ||
      attestation?.source !== 'owner-provided read-only administrator verification of pg_hba_file_rules') {
    failures.push('owner HBA attestation is missing, malformed, or not an administrative read-only verification');
  }
  if (attestation?.target?.host !== TARGET.host || Number(attestation?.target?.port) !== TARGET.port) {
    failures.push('owner HBA attestation target differs from the authorized loopback PostgreSQL instance');
  }
  if (Number(attestation?.observed?.ruleCount) !== 12 || Number(attestation?.observed?.errorCount) !== 0) {
    failures.push('owner HBA attestation does not report 12 parsed rules with zero errors');
  }

  const authorizedTargets = attestation?.authorizedTargets;
  const previousQa = authorizedTargets?.find((item) => item.database === AUTHORIZED_QA_TARGETS[0].database);
  const industrialQa = authorizedTargets?.find((item) => item.database === TARGET.database);
  if (!Array.isArray(authorizedTargets) || authorizedTargets.length !== 2 ||
      !previousQa || JSON.stringify(previousQa.ruleNumbers) !== JSON.stringify([114, 116, 118])) {
    failures.push('owner HBA attestation does not preserve exactly the previously authorized QA target rules');
  }
  if (!industrialQa || JSON.stringify(industrialQa.ruleNumbers) !== JSON.stringify([120]) ||
      industrialQa.type !== 'host' || industrialQa.address !== '127.0.0.1/32' ||
      industrialQa.authMethod !== 'scram-sha-256') {
    failures.push('owner HBA attestation does not bind the industrial QA target to loopback SCRAM rule 120');
  }

  const rejectRules = attestation?.rejectRules;
  const localReject = rejectRules?.find((item) => Number(item.ruleNumber) === 122);
  const hostReject = rejectRules?.find((item) => Number(item.ruleNumber) === 124);
  const sameRoles = (roles) => Array.isArray(roles) && JSON.stringify([...roles].sort()) === JSON.stringify(expectedRoles);
  if (!Array.isArray(rejectRules) || rejectRules.length !== 2 || !localReject ||
      localReject.type !== 'local' || localReject.database !== 'all' ||
      localReject.authMethod !== 'reject' || !sameRoles(localReject.roles)) {
    failures.push('owner HBA attestation is missing the exact local reject rule for both QA roles');
  }
  if (!hostReject || hostReject.type !== 'host' || hostReject.database !== 'all' ||
      hostReject.address !== 'all' || hostReject.authMethod !== 'reject' || !sameRoles(hostReject.roles)) {
    failures.push('owner HBA attestation is missing the exact host reject rule for both QA roles');
  }
  if (Number(attestation?.generalRulesStartAt) !== 128 ||
      [114, 116, 118, 120, 122, 124].some((ruleNumber) => ruleNumber >= Number(attestation?.generalRulesStartAt))) {
    failures.push('owner HBA attestation does not place all specific allow/reject rules before general rules');
  }
  return failures;
}

function readHbaPolicyAttestation() {
  let attestation;
  try {
    attestation = JSON.parse(fs.readFileSync(HBA_POLICY_ATTESTATION_FILE, 'utf8'));
  } catch {
    throw new Error('Owner-provided HBA policy attestation is unavailable or invalid JSON.');
  }
  const failures = validateHbaPolicyAttestation(attestation);
  if (failures.length) throw new Error(`Effective HBA policy attestation failed: ${failures.join('; ')}.`);
  return attestation;
}

function validateConnectionHandshakeResults(databases, results, hbaAttestation) {
  const failures = validateHbaPolicyAttestation(hbaAttestation);
  const databaseByName = new Map(databases.map((database) => [database.database, database]));
  const expectedPairs = new Set();
  for (const target of AUTHORIZED_QA_TARGETS) {
    const database = databaseByName.get(target.database);
    if (!database) {
      failures.push(`${target.database}: authorized QA target is missing from pg_database`);
      continue;
    }
    if (!database.datallowconn) failures.push(`${target.database}: authorized QA target does not accept connections`);
    if (database.database_owner !== target.migrator) {
      failures.push(`${target.database}: implicit pg_database_owner membership is not bound to the authorized owner`);
    }
    for (const role of [TARGET.runtime, TARGET.migrator]) {
      const expectedPair = `${target.database}/${role}`;
      expectedPairs.add(expectedPair);
      const result = results.find((item) => item.database === target.database && item.role === role);
      const aclAllowed = role === TARGET.runtime ? database.runtime_acl_connect : database.migrator_acl_connect;
      if (aclAllowed !== true || !result || result.aclAllowed !== true || result.connected !== true ||
          result.classification !== 'connected') {
        failures.push(`${expectedPair}: authorized QA target must pass its ACL and a real authenticated HBA handshake`);
      }
    }
  }
  for (const result of results) {
    const pair = `${result.database}/${result.role}`;
    if (!expectedPairs.has(pair)) failures.push(`${pair}: handshake evidence is outside the two authorized QA targets`);
  }
  if (results.length !== expectedPairs.size) failures.push('real handshake evidence must contain exactly four authorized target role/database pairs');
  return failures;
}

async function assertEffectiveConnectionIsolation(client, rawEnv = process.env) {
  // The owner-attested HBA policy supplies rejection evidence for every
  // non-target database. Actual network handshakes are limited to the two
  // authorized QA databases; no rejected connection is simulated or probed.
  const hbaAttestation = readHbaPolicyAttestation();
  const listed = await client.query(`
    SELECT d.datname AS database, d.datallowconn,
           pg_get_userbyid(d.datdba) AS database_owner,
           has_database_privilege($1, d.oid, 'CONNECT') AS runtime_acl_connect,
           has_database_privilege($2, d.oid, 'CONNECT') AS migrator_acl_connect
      FROM pg_database d
     ORDER BY d.datname
  `, [TARGET.runtime, TARGET.migrator]);
  const databases = listed.rows;
  const databaseByName = new Map(databases.map((database) => [database.database, database]));
  const results = [];
  for (const target of AUTHORIZED_QA_TARGETS) {
    const database = databaseByName.get(target.database);
    if (!database) continue;
    for (const role of [TARGET.runtime, TARGET.migrator]) {
      const aclAllowed = role === TARGET.runtime ? database.runtime_acl_connect : database.migrator_acl_connect;
      if (aclAllowed !== true) continue;
      const password = role === TARGET.runtime
        ? requiredEnv('DB_TEST_PASSWORD', rawEnv)
        : requiredEnv('TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD', rawEnv);
      const observed = await tryConnectionHandshake({ database: target.database, role, password });
      results.push({ database: target.database, role, aclAllowed, ...observed });
    }
  }

  const failures = validateConnectionHandshakeResults(databases, results, hbaAttestation);
  if (failures.length) throw new Error(`Effective ACL/HBA isolation failed: ${failures.join('; ')}.`);
  return results;
}

async function assertTarget(client, rawEnv = process.env) {
  const result = await client.query(`
    SELECT current_database() AS database, current_user AS role,
           host(inet_server_addr()) AS host, inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS database_owner,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS profile_marker,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_marker,
           has_database_privilege($1, current_database(), 'CONNECT') AS runtime_connect_target,
           has_database_privilege(current_user, current_database(), 'CONNECT') AS migrator_connect_target,
           rr.rolsuper AS runtime_super, rr.rolcreatedb AS runtime_createdb, rr.rolcreaterole AS runtime_createrole,
           rr.rolreplication AS runtime_replication, rr.rolbypassrls AS runtime_bypassrls, rr.rolcanlogin AS runtime_can_login,
           mr.rolsuper AS migrator_super, mr.rolcreatedb AS migrator_createdb, mr.rolcreaterole AS migrator_createrole,
           mr.rolreplication AS migrator_replication, mr.rolbypassrls AS migrator_bypassrls, mr.rolcanlogin AS migrator_can_login,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE pg_has_role($1,m.roleid,'MEMBER') AND m.roleid<>rr.oid) AS runtime_has_inherited_roles,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE pg_has_role(current_user,m.roleid,'MEMBER') AND m.roleid<>mr.oid) AS migrator_has_inherited_roles
      FROM pg_database d JOIN pg_roles rr ON rr.rolname=$1 JOIN pg_roles mr ON mr.rolname=current_user
     WHERE d.datname=current_database()
       AND current_database() IS NOT DISTINCT FROM $2
       AND current_user IS NOT DISTINCT FROM $3
       AND host(inet_server_addr()) IS NOT DISTINCT FROM $4
       AND inet_server_port() IS NOT DISTINCT FROM $5
  `, [TARGET.runtime, TARGET.database, TARGET.migrator, TARGET.host, TARGET.port]);
  const identity = result.rows[0];
  if (!identity || identity.database !== TARGET.database || identity.role !== TARGET.migrator || identity.host !== TARGET.host || Number(identity.port) !== TARGET.port ||
      identity.database_owner !== TARGET.migrator || identity.profile_marker !== TARGET.marker || identity.instance_marker !== requiredEnv('DB_TEST_INSTANCE_ID', rawEnv) ||
      !identity.runtime_connect_target || !identity.migrator_connect_target ||
      !identity.runtime_can_login || !identity.migrator_can_login ||
      identity.runtime_super || identity.runtime_createdb || identity.runtime_createrole || identity.runtime_replication || identity.runtime_bypassrls ||
      identity.migrator_super || identity.migrator_createdb || identity.migrator_createrole || identity.migrator_replication || identity.migrator_bypassrls ||
      identity.runtime_has_inherited_roles || identity.migrator_has_inherited_roles) throw new Error('QA industrial target identity or effective role isolation failed.');

  await assertEffectiveConnectionIsolation(client, rawEnv);

  const expectedNames = new Map(MASTER_DATA_TABLES.flatMap(({ table }) => [
    [`trg_qa_no_delete_${table}`, { table, event: 'DELETE', granularity: 'ROW' }],
    [`trg_qa_no_truncate_${table}`, { table, event: 'TRUNCATE', granularity: 'STATEMENT' }],
  ]));
  const triggerResult = await client.query(`
    SELECT t.tgname AS name, c.relname AS table_name, t.tgenabled,
           t.tgtype::int AS trigger_type, p.proname AS function_name,
           pg_get_userbyid(p.proowner) AS function_owner, p.prosecdef AS security_definer,
           p.prosrc AS function_source, pg_get_triggerdef(t.oid,true) AS definition
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_proc p ON p.oid=t.tgfoid
     WHERE n.nspname='public' AND NOT t.tgisinternal
       AND (t.tgname LIKE 'trg_qa_no_%' OR p.proname='tf_qa_protect_master_data')
     ORDER BY c.relname,t.tgname
  `);
  if (triggerResult.rowCount !== 60) throw new Error(`Expected exact 60 QA protection triggers; found ${triggerResult.rowCount}.`);
  const seen = new Set();
  for (const trigger of triggerResult.rows) {
    const expected = expectedNames.get(trigger.name);
    const expectedTriggerType = expected?.event === 'DELETE' ? 11 : 34; // BEFORE+ROW+DELETE or BEFORE+TRUNCATE+STATEMENT
    const kindMatches = expected && trigger.trigger_type === expectedTriggerType;
    if (!expected || seen.has(trigger.name) || expected.table !== trigger.table_name || !kindMatches || !['O','A'].includes(trigger.tgenabled) ||
        trigger.function_name !== 'tf_qa_protect_master_data' || trigger.function_owner !== TARGET.migrator || trigger.security_definer ||
        !trigger.definition.includes('tf_qa_protect_master_data()') ||
        !trigger.function_source.includes("current_setting('app.allow_master_data_mutation', true) = 'on'") ||
        !trigger.function_source.includes("TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE'") ||
        !trigger.function_source.includes('[QA_MASTER_DATA_GUARD]') || !trigger.function_source.includes("USING ERRCODE = '42501'")) {
      throw new Error(`QA guard trigger contract failed: ${trigger.name}.`);
    }
    seen.add(trigger.name);
  }
  if (seen.size !== expectedNames.size) throw new Error('QA guard trigger set differs from the expected 60 names.');
}

async function resolveWarehouseArea(client) {
  const result = await client.query(`SELECT id, code, name, description, is_active FROM public.areas WHERE code='ALMACEN' ORDER BY id`);
  const valid = result.rows.filter((row) => row.is_active === true &&
    (row.name === 'Almacén' || (row.name === 'QA TEST_ONLY Almacén' && String(row.description || '').startsWith('TEST_ONLY:'))));
  if (result.rowCount !== 1 || valid.length !== 1) throw new Error('Expected exactly one active canonical/QA_TEST_ONLY ALMACEN area; no fixed ID is assumed.');
  return valid[0];
}

const ACL_PLAN = Object.freeze({
  // Read-only endpoints used by the authorized industrial scenarios must be
  // able to read the exact WIP/lot/traceability relations they expose. These
  // grants stay at SELECT; write privileges remain separately allowlisted.
  // `traceability_events` and Corte orders are table-level because the
  // authenticated detail/list responses read complete event/order records.
  select: [
    'areas','users','roles','permissions','role_permissions','materials','material_locations','material_units','suppliers','qr_codes','qr_batches','inventories',
    'area_process_scrap_logs','corte_laminado_order_items','corte_laminado_orders','lotes','material_consumption_items','material_consumptions',
    'traceability_events','telares_scrap_observations','viajero_rolls','viajero_routing_logs','wip_inventories',
  ],
  insert: ['qr_batches','qr_codes','traceability_events','lotes','inventories'],
  update: ['qr_codes'],
  selectColumns: Object.freeze({
    // QR genealogy renders only these LoomRun fields from its ViajeroRoll join.
    loom_runs: ['id','folio','operator_id','shift','status','meters_planned','meters_produced','total_weight_produced_kg','started_at','created_at','finished_at'],
  }),
  insertColumns: Object.freeze({
    // Receipt writes only its persisted movement fields; the caller disables
    // RETURNING so the runtime does not need read access to this ledger.
    inventory_movements: ['id','uuid','inventory_id','type','quantity_change','from_location_id','to_location_id','performed_by','notes','unit_cost','total_cost','area_id','source_reference','created_at','updated_at'],
  }),
  updateColumns: Object.freeze({ inventories: ['amount','updated_at'] }),
  namedSequences: ['qr_code_serial_seq'],
});

// RUN-16 query requirements are derived from extrusion.service.js. The
// ExtruderQueue endpoints call findAll without an attributes list. Grant
// SELECT only on the ORM-declared queue fields so those reads work without
// exposing unrelated/legacy columns; other explicit projections remain
// column-scoped. A pending schedule is a runner precondition blocker because
// its promotion also deletes a row, which is outside this ACL allowlist.
const RUN16_ACL_PLAN = Object.freeze({
  select: [
    'extrusion_shift_sessions',
    'extrusion_shift_mixture_handoffs',
    'traceable_items',
  ],
  insert: [],
  update: [],
  selectColumns: Object.freeze({
    system_settings: ['key', 'value', 'updated_by', 'updated_at'],
    extruder_queues: ['id', 'extruder_id', 'consumption_order_qr_id', 'consumption_order_id', 'formula_id', 'process_preparation_id', 'shift_session_id', 'mixture_balance_initial_kg', 'output_pti_product_id', 'output_pti_color', 'priority', 'status', 'is_silo_kit', 'notes', 'created_at', 'updated_at'],
    process_formulas: ['id', 'name'],
    // getPausedDraftReservations filters by from_area_id when formula details
    // calculate available WIP. PostgreSQL requires SELECT on filter columns.
    process_preparations: ['id', 'folio', 'formula_id', 'prepared_at', 'shift_session_id', 'to_area_id', 'from_area_id', 'destination_qr_code_id', 'total_quantity', 'status', 'remaining_quantity_kg', 'notes', 'metadata', 'created_at', 'formula_snapshot', 'transformed_cost_per_kg', 'transformed_value_snapshot', 'cost_valuation_status'],
    process_preparation_inputs: ['id', 'preparation_id', 'material_id', 'source_silo_id', 'source_lote_id', 'source_qr_code_id', 'quantity', 'unit'],
    extrusion_production_entries: ['id', 'extruder_id', 'queue_id', 'process_preparation_id', 'mixture_qr', 'pieces', 'net_weight_kg', 'standard_unit_weight_kg', 'weight_source', 'recorded_at', 'voided_at', 'shift_session_id', 'pti_product_id', 'mixture_consumed_kg', 'production_value', 'pti_color_snapshot', 'rack_id'],
    extrusion_scrap_logs: ['id', 'extruder_id', 'shift_session_id', 'from_mixture_qr_id', 'to_mixture_qr_id', 'scrap_weight_kg', 'transition_id', 'source_production_entry_id', 'category', 'color', 'estimated_weight_kg', 'actual_weight_kg', 'valuation_unit_cost', 'valuation_total_cost', 'valuation_status', 'source_lote_id', 'from_mix_share', 'to_mix_share', 'shift_code', 'mixture_consumption_applied', 'actual_weight_method', 'shift_closure_id', 'weighed_by', 'weighed_at', 'reason', 'notes', 'logged_by', 'created_at', 'updated_at'],
    extrusion_shift_closures: ['id', 'shift_date', 'shift_code', 'extruder_id', 'status', 'mass_balance_snapshot', 'estimated_scrap_kg', 'actual_scrap_kg'],
    extrusion_transitions: ['id', 'extruder_id', 'from_queue_id', 'to_queue_id', 'started_at', 'shift_session_id', 'purge_weight_kg', 'remnant_weight_kg', 'from_mixture_qr', 'to_mixture_qr', 'purge_weighed_at', 'remnant_weighed_at', 'shift_code', 'closed_at', 'closed_by', 'status', 'notes'],
    extruders: ['id', 'name', 'code', 'is_active'],
    formulas: ['id', 'name', 'code'],
    pti_products: ['id', 'code', 'name'],
    pti_racks: ['custody_shift_session_id'],
  }),
  insertColumns: Object.freeze({
    extrusion_shift_sessions: ['shift_date', 'shift_code', 'supervisor_id', 'opened_at', 'status', 'created_at', 'updated_at'],
    // Sequelize includes id=DEFAULT when inserting a handoff.
    extrusion_shift_mixture_handoffs: ['id', 'from_shift_session_id', 'to_shift_session_id', 'extruder_id', 'queue_id', 'process_preparation_id', 'mixture_qr', 'formula_id', 'pti_color', 'remaining_balance_kg', 'status', 'balance_captured_by', 'balance_captured_at', 'accepted_by', 'accepted_at', 'notes', 'created_at', 'updated_at'],
    // RUN-16 closes the used extruder through the authorized UI before the
    // supervisor handoff. Keep this column-scoped; the service returns only
    // the generated id so no broad closure-table SELECT is needed.
    extrusion_shift_closures: ['extruder_id', 'shift_date', 'shift_code', 'status', 'estimated_scrap_kg', 'actual_scrap_kg', 'variance_kg', 'mass_balance_snapshot', 'estimated_scrap_cost', 'actual_scrap_cost', 'variance_cost', 'closed_by', 'closed_at', 'notes', 'created_at', 'updated_at'],
  }),
  updateColumns: Object.freeze({
    extrusion_shift_sessions: ['handoff_ready_at', 'handoff_ready_by', 'status', 'closed_at', 'closed_by', 'closing_snapshot', 'updated_at'],
    extruder_queues: ['shift_session_id', 'mixture_balance_initial_kg', 'notes', 'updated_at'],
    traceable_items: ['updated_by', 'updated_at'],
    pti_racks: ['custody_shift_session_id', 'updated_at'],
    extrusion_scrap_logs: ['actual_weight_kg', 'scrap_weight_kg', 'valuation_unit_cost', 'valuation_total_cost', 'valuation_status', 'weighed_by', 'weighed_at', 'actual_weight_method', 'mixture_consumption_applied', 'shift_closure_id', 'updated_at'],
    extrusion_transitions: ['status', 'closed_at', 'closed_by', 'updated_at'],
  }),
  namedSequences: [],
});

// Read-only projections for shell notifications and the warehouse order list.
// getOrders selects every ConsumptionOrder model attribute and explicitly
// projects requester, resolver and requesting_area through their own ACLs.
const AUXILIARY_READ_ACL_PLAN = Object.freeze({
  select: [],
  insert: [],
  update: [],
  selectColumns: Object.freeze({
    notifications: ['recipient_id', 'id', 'type', 'title', 'message', 'is_read', 'read_at', 'created_at'],
    consumption_orders: ['id', 'uuid', 'order_number', 'status', 'requested_by', 'requesting_area_id',
      'resolved_by', 'qr_code_id', 'notes', 'resolved_at', 'created_at', 'updated_at'],
    // getPtiRacks projects the complete PtiRack model. The custody column is
    // already covered by RUN16_ACL_PLAN. Keep reads scoped to model columns.
    pti_racks: ['id', 'rack_code', 'qr_code', 'current_pti_type_id', 'current_pti_product_id',
      'destination_subarea_id', 'destination_route', 'current_quantity', 'min_capacity', 'max_capacity',
      'status', 'location_name', 'unit_price', 'unit_cost_per_kg', 'unit_weight_kg', 'container_type',
      'tare_weight_kg', 'weighed_gross_weight_kg', 'weighed_material_net_weight_kg',
      'weighed_quantity_spools', 'weighed_at', 'weighed_by', 'created_at', 'updated_at'],
  }),
  insertColumns: Object.freeze({}),
  updateColumns: Object.freeze({}),
  namedSequences: [],
});

function mergeAclPlans(...plans) {
  const merged = { select: new Set(), insert: new Set(), update: new Set(), selectColumns: {}, insertColumns: {}, updateColumns: {}, namedSequences: new Set() };
  for (const plan of plans) {
    for (const privilege of ['select', 'insert', 'update']) for (const table of plan[privilege] || []) merged[privilege].add(table);
    for (const privilege of ['selectColumns', 'insertColumns', 'updateColumns']) {
      for (const [table, columns] of Object.entries(plan[privilege] || {})) {
        merged[privilege][table] = [...new Set([...(merged[privilege][table] || []), ...columns])];
      }
    }
    for (const sequence of plan.namedSequences || []) merged.namedSequences.add(sequence);
  }
  return {
    select: [...merged.select].sort(), insert: [...merged.insert].sort(), update: [...merged.update].sort(),
    selectColumns: merged.selectColumns, insertColumns: merged.insertColumns, updateColumns: merged.updateColumns,
    namedSequences: [...merged.namedSequences].sort(),
  };
}

// The warehouse ODC workflow creates an order and its FIFO lines, then transfers
// the scanned lot to WIP with a child QR and genealogy. Sequelize returns model
// projections on INSERT; keep each write restricted to the fields it persists.
const ORDER_WORKFLOW_ACL_PLAN = Object.freeze({
  select: [], insert: [], update: [], namedSequences: [],
  selectColumns: Object.freeze({
    // GET traceability/scan always reads the complete QrAreaAssignment model.
    qr_area_assignments: ['id','qr_code_id','area_id','assigned_to_user_id','status','assigned_at','released_at','notes','created_by','updated_by','created_at','updated_at'],
    consumption_order_items: ['id','order_id','material_id','lote_id','requested_quantity','fulfilled_quantity','unit_id','child_qr_id','created_at','updated_at'],
    traceability_movements: ['id','traceable_item_id','qr_code_id','movement_type','from_area_id','to_area_id','quantity','unit','balance_after','reference_folio','notes','metadata','performed_by','performed_at','created_at','updated_at'],
    traceability_links: ['id','parent_traceable_item_id','child_traceable_item_id','parent_qr_code_id','child_qr_code_id','link_type','quantity_used','quantity_generated','scrap_quantity','unit','process_area_id','notes','metadata','created_by','created_at','updated_at'],
  }),
  insertColumns: Object.freeze({
    // Sequelize's PostgreSQL INSERT explicitly includes id=DEFAULT.
    consumption_orders: ['id','uuid','order_number','status','requested_by','requesting_area_id','notes','created_at','updated_at'],
    consumption_order_items: ['id','order_id','material_id','lote_id','requested_quantity','fulfilled_quantity','unit_id','child_qr_id','created_at','updated_at'],
    wip_inventories: ['id','material_id','lote_id','qr_code_id','area_id','amount','created_at','updated_at'],
    traceable_items: ['id','qr_code_id','item_type','material_id','product_name','origin_area_id','current_area_id','quantity_initial','quantity_current','unit','status','reference_folio','supplier_lot','supplier_reference','location','metadata','notes','created_by','updated_by','created_at','updated_at'],
    traceability_movements: ['id','traceable_item_id','qr_code_id','movement_type','from_area_id','to_area_id','quantity','unit','balance_after','reference_folio','notes','metadata','performed_by','performed_at','created_at','updated_at'],
    traceability_links: ['id','parent_traceable_item_id','child_traceable_item_id','parent_qr_code_id','child_qr_code_id','link_type','quantity_used','quantity_generated','scrap_quantity','unit','process_area_id','notes','metadata','created_by','created_at','updated_at'],
    inventory_movements: ['consumption_order_id','consumption_order_item_id','cost_treatment'],
  }),
  updateColumns: Object.freeze({
    consumption_orders: ['qr_code_id','status','resolved_by','resolved_at','updated_at'],
    consumption_order_items: ['lote_id','requested_quantity','fulfilled_quantity','child_qr_id','updated_at'],
    lotes: ['available_amount','is_active','updated_at'],
    wip_inventories: ['amount','updated_at'],
    traceable_items: ['quantity_initial','quantity_current','status'],
  }),
});

const { MIX_ACL_PLAN } = require('./industrial-mix-acl.v1.cjs');
const { QUEUE_ACTIVATION_ACL_PLAN } = require('./industrial-queue-activation-acl.v1.cjs');
const { RACK_CREATE_ACL_PLAN } = require('./industrial-rack-create-acl.v1.cjs');
const { RUN07_INGRESS_ACL_PLAN } = require('./industrial-run07-ingress-acl.v1.cjs');
const { SILO_READ_ACL_PLAN } = require('./industrial-silo-read-acl.v1.cjs');
const { TELARES_READ_ACL_PLAN } = require('./industrial-telares-read-acl.v2.cjs');
const EFFECTIVE_ACL_PLAN = mergeAclPlans(ACL_PLAN, RUN16_ACL_PLAN, AUXILIARY_READ_ACL_PLAN, ORDER_WORKFLOW_ACL_PLAN, MIX_ACL_PLAN, QUEUE_ACTIVATION_ACL_PLAN, RACK_CREATE_ACL_PLAN, RUN07_INGRESS_ACL_PLAN, SILO_READ_ACL_PLAN, TELARES_READ_ACL_PLAN);
const RUNTIME_READ_ONLY_TABLES = Object.freeze([
  ...MASTER_DATA_TABLES.map(({ table }) => table),
  'traceflow_test_environment',
]);
const RUNTIME_AUTH_UPDATE_COLUMNS = Object.freeze({
  users: Object.freeze(['last_login_at', 'session_token']),
});

function expectedRuntimeTablePrivileges(plan = EFFECTIVE_ACL_PLAN) {
  const expected = new Map(RUNTIME_READ_ONLY_TABLES.map((table) => [table, new Set(['SELECT'])]));
  for (const table of plan.select) (expected.get(table) || (expected.set(table, new Set()), expected.get(table))).add('SELECT');
  for (const table of plan.insert) (expected.get(table) || (expected.set(table, new Set()), expected.get(table))).add('INSERT');
  for (const table of plan.update) (expected.get(table) || (expected.set(table, new Set()), expected.get(table))).add('UPDATE');
  for (const privilege of ['selectColumns', 'insertColumns', 'updateColumns']) {
    for (const table of Object.keys(plan[privilege])) if (!expected.has(table)) expected.set(table, new Set());
  }
  return expected;
}

function validateAclPlan(plan = EFFECTIVE_ACL_PLAN, name = 'ACL_PLAN') {
  for (const [privilege, relations] of Object.entries({ select: plan.select, insert: plan.insert, update: plan.update })) {
    if (new Set(relations).size !== relations.length || relations.some((relation) => !/^[a-z][a-z0-9_]*$/.test(relation))) {
      throw new Error(`${name} ${privilege} contains duplicate or unsafe relation names.`);
    }
  }
  for (const privilege of ['selectColumns', 'insertColumns', 'updateColumns']) {
    for (const [relation, columns] of Object.entries(plan[privilege] || {})) {
      if (!/^[a-z][a-z0-9_]*$/.test(relation) || !columns.length || new Set(columns).size !== columns.length ||
          columns.some((column) => !/^[a-z][a-z0-9_]*$/.test(column))) {
        throw new Error(`${name} ${privilege} contains duplicate or unsafe identifiers.`);
      }
      const tablePrivilege = privilege.replace('Columns', '');
      if (plan[tablePrivilege].includes(relation)) throw new Error(`${name} grants both table and column ${tablePrivilege.toUpperCase()} on ${relation}.`);
    }
  }
  if (new Set(plan.namedSequences).size !== plan.namedSequences.length ||
      plan.namedSequences.some((sequence) => !/^[a-z][a-z0-9_]*$/.test(sequence))) {
    throw new Error(`${name} namedSequences contains duplicate or unsafe identifiers.`);
  }
}
validateAclPlan(ACL_PLAN, 'ACL_PLAN');
validateAclPlan(RUN16_ACL_PLAN, 'RUN16_ACL_PLAN');
validateAclPlan(AUXILIARY_READ_ACL_PLAN, 'AUXILIARY_READ_ACL_PLAN');
validateAclPlan(ORDER_WORKFLOW_ACL_PLAN, 'ORDER_WORKFLOW_ACL_PLAN');
validateAclPlan(MIX_ACL_PLAN, 'MIX_ACL_PLAN');
validateAclPlan(QUEUE_ACTIVATION_ACL_PLAN, 'QUEUE_ACTIVATION_ACL_PLAN');
validateAclPlan(RACK_CREATE_ACL_PLAN, 'RACK_CREATE_ACL_PLAN');
validateAclPlan(RUN07_INGRESS_ACL_PLAN, 'RUN07_INGRESS_ACL_PLAN');
validateAclPlan();

async function resolvedSequences(client) {
  const insertRelations = [...new Set([...EFFECTIVE_ACL_PLAN.insert, ...Object.keys(EFFECTIVE_ACL_PLAN.insertColumns)])].sort();
  const result = await client.query(`SELECT table_name,
      to_regclass(format('%I.%I','public',table_name)) IS NOT NULL AS exists,
      pg_get_serial_sequence(format('%I.%I','public',table_name),'id') AS sequence
    FROM unnest($1::text[]) AS t(table_name) ORDER BY table_name`, [insertRelations]);
  if (result.rowCount !== insertRelations.length || result.rows.some((row) => !row.exists || !row.sequence)) {
    throw new Error('One or more approved INSERT relations have no resolvable ID sequence.');
  }
  const named = await client.query(`SELECT name, to_regclass(format('%I.%I','public',name))::text AS sequence
    FROM unnest($1::text[]) AS t(name) ORDER BY name`, [EFFECTIVE_ACL_PLAN.namedSequences]);
  if (named.rowCount !== EFFECTIVE_ACL_PLAN.namedSequences.length || named.rows.some((row) => !row.sequence)) {
    throw new Error('One or more approved named sequences are missing.');
  }
  // regclass::text omits "public." for relations already on search_path. The
  // lookup above explicitly qualifies the schema, so canonicalize its safe,
  // plan-validated identifier instead of trusting the session search_path.
  const names = [...new Set([
    ...result.rows.map((row) => row.sequence),
    ...named.rows.map((row) => `public.${row.name}`),
  ])].sort();
  if (names.some((name) => !/^public\.[a-z0-9_]+$/.test(name))) throw new Error('Unexpected sequence identifier format.');
  return names;
}

async function verifyRuntimeAcl(client, sequences, { exact = false } = {}) {
  // The industrial protection migration intentionally grants SELECT on the
  // protected Master Data set and the marker table. Preserve that read-only
  // contract; this workflow adds only its separately allowlisted operational
  // writes and column-scoped reads/updates.
  const expected = expectedRuntimeTablePrivileges();
  const tableRows = await client.query(`SELECT c.relname AS table_name,
      has_table_privilege($1,c.oid,'SELECT') AS can_select,
      has_table_privilege($1,c.oid,'INSERT') AS can_insert,
      has_table_privilege($1,c.oid,'UPDATE') AS can_update,
      has_table_privilege($1,c.oid,'DELETE') AS can_delete,
      has_table_privilege($1,c.oid,'TRUNCATE') AS can_truncate,
      has_table_privilege($1,c.oid,'REFERENCES') AS can_references
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') ORDER BY c.relname`, [TARGET.runtime]);
  for (const table of expected.keys()) if (!tableRows.rows.some((row) => row.table_name === table)) throw new Error(`ACL allowlist relation is missing: ${table}.`);
  for (const row of tableRows.rows) {
    const allowed = expected.get(row.table_name) || new Set();
    const actual = new Set();
    if (row.can_select) actual.add('SELECT');
    if (row.can_insert) actual.add('INSERT');
    if (row.can_update) actual.add('UPDATE');
    if (row.can_delete) actual.add('DELETE');
    if (row.can_truncate) actual.add('TRUNCATE');
    if (row.can_references) actual.add('REFERENCES');
    for (const privilege of ['DELETE','TRUNCATE','REFERENCES']) if (actual.has(privilege)) throw new Error(`Runtime has forbidden effective ${privilege} privilege on ${row.table_name}.`);
    if (exact && [...new Set([...allowed,...actual])].some((privilege) => allowed.has(privilege) !== actual.has(privilege))) {
      throw new Error(`Runtime effective table ACL differs from the exact allowlist at ${row.table_name}.`);
    }
    if (!exact && [...actual].some((privilege) => !allowed.has(privilege))) throw new Error(`Runtime has excess effective privilege on ${row.table_name}.`);
  }

  const columnRows = await client.query(`SELECT c.relname AS table_name, a.attname AS column_name,
      has_column_privilege($1,c.oid,a.attnum,'SELECT') AS can_select,
      has_column_privilege($1,c.oid,a.attnum,'INSERT') AS can_insert,
      has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS can_update,
      has_column_privilege($1,c.oid,a.attnum,'REFERENCES') AS can_references
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') ORDER BY c.relname,a.attnum`, [TARGET.runtime]);
  for (const row of columnRows.rows) {
    const allowed = expected.get(row.table_name) || new Set();
    if (row.can_references) throw new Error(`Runtime has forbidden effective column REFERENCES on ${row.table_name}.${row.column_name}.`);
    const selectAllowed = allowed.has('SELECT') || (EFFECTIVE_ACL_PLAN.selectColumns[row.table_name] || []).includes(row.column_name);
    const insertAllowed = allowed.has('INSERT') || (EFFECTIVE_ACL_PLAN.insertColumns[row.table_name] || []).includes(row.column_name);
    const updateAllowed = allowed.has('UPDATE') ||
      (EFFECTIVE_ACL_PLAN.updateColumns[row.table_name] || []).includes(row.column_name) ||
      (RUNTIME_AUTH_UPDATE_COLUMNS[row.table_name] || []).includes(row.column_name);
    if (row.can_insert && !insertAllowed) throw new Error(`Runtime has forbidden effective column INSERT on ${row.table_name}.${row.column_name}.`);
    if (row.can_update && !updateAllowed) throw new Error(`Runtime has forbidden effective column UPDATE on ${row.table_name}.${row.column_name}.`);
    if (row.can_select && !selectAllowed) throw new Error(`Runtime has forbidden effective column SELECT on ${row.table_name}.${row.column_name}.`);
    if (exact && ((row.can_insert !== insertAllowed) ||
        (row.can_update !== updateAllowed) ||
        (row.can_select !== selectAllowed))) {
      throw new Error(`Runtime effective column ACL differs from exact allowlist at ${row.table_name}.${row.column_name}.`);
    }
  }

  const sequenceRows = await client.query(`SELECT n.nspname AS schema_name, c.relname AS sequence_name,
      has_sequence_privilege($1,c.oid,'USAGE') AS can_use,
      has_sequence_privilege($1,c.oid,'SELECT') AS can_select,
      has_sequence_privilege($1,c.oid,'UPDATE') AS can_update
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S' ORDER BY n.nspname,c.relname`, [TARGET.runtime]);
  const allowedSeqNames = new Set(sequences);
  for (const row of sequenceRows.rows) {
    const qualified = `${row.schema_name}.${row.sequence_name}`;
    if ((row.can_use || row.can_select || row.can_update) && !allowedSeqNames.has(qualified)) throw new Error(`Runtime has an effective privilege on non-allowlisted sequence ${qualified}.`);
    if (row.can_update || row.can_select) throw new Error(`Runtime has excess effective sequence privilege on ${qualified}.`);
    if (exact && allowedSeqNames.has(qualified) && !row.can_use) throw new Error(`Runtime sequence ACL differs from exact USAGE-only allowlist at ${qualified}.`);
  }

  const unsafe = await client.query(`SELECT n.nspname AS schema_name FROM pg_namespace n WHERE has_schema_privilege($1,n.oid,'CREATE')
    UNION ALL SELECT n.nspname FROM pg_namespace n WHERE n.nspname NOT IN ('public','pg_catalog','information_schema') AND has_schema_privilege($1,n.oid,'USAGE')
    UNION ALL SELECT format('%I.%I',n.nspname,p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND p.prosecdef AND has_function_privilege($1,p.oid,'EXECUTE')
  `, [TARGET.runtime]);
  if (unsafe.rowCount) throw new Error(`Runtime has excess effective schema/function access (${unsafe.rowCount} findings).`);
  const publicSchema = await client.query("SELECT has_schema_privilege($1,'public','USAGE') AS can_use", [TARGET.runtime]);
  if (!publicSchema.rows[0]?.can_use) throw new Error('Runtime lacks effective USAGE on public schema.');
  const dbRows = await client.query(`SELECT has_database_privilege($1,current_database(),'CONNECT') AS target_connect,
      has_database_privilege($1,current_database(),'CREATE') AS target_create, has_database_privilege($1,current_database(),'TEMP') AS target_temp
    WHERE current_database() IS NOT DISTINCT FROM $2`, [TARGET.runtime,TARGET.database]);
  if (!dbRows.rows[0]?.target_connect || dbRows.rows[0].target_create || dbRows.rows[0].target_temp) throw new Error('Runtime database-level ACL is outside its expected connect-only scope.');
  return {
    tablesChecked: tableRows.rowCount,
    columnsChecked: columnRows.rowCount,
    sequencesChecked: sequenceRows.rowCount,
    effectiveTablePrivileges: tableRows.rows.map((row) => ({ table: row.table_name, select: row.can_select, insert: row.can_insert, update: row.can_update, delete: row.can_delete, truncate: row.can_truncate, references: row.can_references })),
    effectiveSequencePrivileges: sequenceRows.rows.filter((row) => row.can_use || row.can_select || row.can_update).map((row) => ({ sequence: row.sequence_name, usage: row.can_use, select: row.can_select, update: row.can_update })),
  };
}

async function assertRuntimeAcl(client, sequences, { after = false } = {}) {
  return verifyRuntimeAcl(client, sequences, { exact: after });
}

async function lockFingerprintedTables(client, mode) {
  for (const { table } of MASTER_DATA_TABLES) {
    const lockMode = mode === 'rbac' && table === 'role_permissions' ? 'SHARE ROW EXCLUSIVE' : 'SHARE';
    await client.query(`LOCK TABLE public."${table}" IN ${lockMode} MODE`);
  }
}

function readProtectedJsonArtifact(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Protected industrial evidence must be a regular file.');
  const bytes = fs.readFileSync(file);
  return { document: JSON.parse(bytes.toString('utf8')), fileSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function loadOptionalBaselineExtension({ directory, expectedInstanceId, extensionModule } = {}) {
  const transition = require('./verify-fingerprint-transition');
  const extension = extensionModule || require('./industrial-certification-baseline-extension.v2.cjs');
  const protectedDirectory = directory || transition.getProtectedDirectory();
  if (typeof extension.readAndVerifyExtensionChain === 'function') {
    const localDataDir = path.resolve(protectedDirectory, '..', '..');
    const artifact = extension.readAndVerifyExtensionChain({ localDataDir, expectedInstanceId });
    if (artifact && expectedInstanceId && artifact.document?.target?.instanceId !== String(expectedInstanceId).trim()) {
      const error = new Error('Protected baseline extension belongs to a different industrial instance.');
      error.code = 'BASELINE_EXTENSION_INSTANCE_MISMATCH';
      throw error;
    }
    return artifact;
  }

  // Backward-compatible injectable path for the existing offline isolation tests.
  const file = extension.getExtensionArtifactPath(protectedDirectory);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    const error = new Error('Protected baseline extension must be a regular non-symlink file.');
    error.code = 'BASELINE_EXTENSION_FILE_INVALID';
    throw error;
  }
  const artifact = extension.readAndVerifyExtension(protectedDirectory);
  const instanceId = String(expectedInstanceId || '').trim();
  if (instanceId && artifact.document?.target?.instanceId !== instanceId) {
    const error = new Error('Protected baseline extension belongs to a different industrial instance.');
    error.code = 'BASELINE_EXTENSION_INSTANCE_MISMATCH';
    throw error;
  }
  return artifact;
}

function assertLiveFingerprintAgainstApprovedBaseline({ liveHistoricalV2, liveCandidateV3, operatingBaseline,
  baselineExtension, expectedInstanceId, extensionModule } = {}) {
  if (!baselineExtension) {
    const differences = compareFingerprint(liveCandidateV3, operatingBaseline?.operatingFingerprint);
    if (differences.length) throw new Error(`Live v3 Master Data differs from the sealed post-initialization baseline (${differences.join('; ')}).`);
    return Object.freeze({
      approvedFingerprint: operatingBaseline.operatingFingerprint,
      historicalBaselineV2: null,
      source: 'OPERATING_BASELINE',
    });
  }

  const extension = extensionModule || require('./industrial-certification-baseline-extension.v2.cjs');
  const document = baselineExtension.document || baselineExtension;
  const targetInstanceId = String(document.target?.instanceId || '');
  if (!targetInstanceId || (expectedInstanceId && targetInstanceId !== String(expectedInstanceId))) {
    const error = new Error('Protected baseline extension is not bound to the configured industrial instance.');
    error.code = 'BASELINE_EXTENSION_INSTANCE_MISMATCH';
    throw error;
  }
  if (operatingBaseline && document.priorOperatingSeal?.document?.operatingFingerprint?.globalMasterDataSha256 !==
      operatingBaseline.operatingFingerprint?.globalMasterDataSha256) {
    const error = new Error('Baseline extension does not preserve the current original operating seal.');
    error.code = 'BASELINE_EXTENSION_PRIOR_SEAL_MISMATCH';
    throw error;
  }
  extension.assertLiveFingerprintMatchesExtension(liveCandidateV3, baselineExtension);

  const historicalAfter = document.extensionEvidence?.historicalV2?.after;
  const historicalDifferences = compareFingerprint(liveHistoricalV2, historicalAfter);
  if (historicalDifferences.length) {
    const error = new Error(`Live historical projection differs from the sealed extension: ${historicalDifferences.join('; ')}.`);
    error.code = 'BASELINE_EXTENSION_HISTORICAL_MISMATCH';
    error.differences = historicalDifferences;
    throw error;
  }

  return Object.freeze({
    approvedFingerprint: document.finalOperatingFingerprint,
    historicalBaselineV2: historicalAfter,
    source: `BASELINE_EXTENSION_V${baselineExtension.chainVersion || 1}`,
  });
}

function assertExtensionHistoricalRowHashes(liveRows, extensionDocument) {
  const expectedTables = extensionDocument?.extensionEvidence?.historicalV2?.after?.tables;
  if (!(liveRows instanceof Map) || liveRows.size !== MASTER_DATA_TABLES.length ||
      !Array.isArray(expectedTables) || expectedTables.length !== MASTER_DATA_TABLES.length) {
    const error = new Error('Live and sealed historical row snapshots must cover the complete protected table contract.');
    error.code = 'BASELINE_EXTENSION_HISTORICAL_ROWS_MISMATCH';
    throw error;
  }
  const expected = new Map(expectedTables.map((table) => [table.table, table.rowHashes]));
  for (const { table } of MASTER_DATA_TABLES) {
    if (!Array.isArray(liveRows.get(table)) || JSON.stringify(liveRows.get(table)) !== JSON.stringify(expected.get(table))) {
      const error = new Error(`Live historical row hashes differ from the sealed extension at ${table}.`);
      error.code = 'BASELINE_EXTENSION_HISTORICAL_ROWS_MISMATCH';
      throw error;
    }
  }
  return true;
}

function createAclBaselineExtensionModule(v2 = require('./industrial-certification-baseline-extension.v2.cjs'),
  v3 = require('./industrial-certification-baseline-extension.v3.cjs')) {
  return Object.freeze({
    readAndVerifyExtensionChain: v3.readAndVerifyExtensionChainV3,
    readRowHashSnapshots: v2.readRowHashSnapshots,
    assertLiveFingerprintMatchesExtension(live, artifact) {
      return artifact.chainVersion === 3
        ? v3.assertLiveFingerprintMatchesExtensionV3(live, artifact)
        : v2.assertLiveFingerprintMatchesExtension(live, artifact);
    },
  });
}

async function assertCurrentOperatingBaseline(client, rawEnv = process.env, extensionOverride, { forAcl = false } = {}) {
  const transition = require('./verify-fingerprint-transition');
  const operating = require('./seal-operating-baseline');
  const { baseline, fileSha256: baselineFileSha256 } = transition.loadPinnedBaseline();
  const candidateArtifact = readProtectedJsonArtifact(transition.candidateArtifactPath());
  const initReport = readProtectedJsonArtifact(operating.getInitReportPath());
  const operationalBaseline = readProtectedJsonArtifact(operating.getOperatingBaselinePath());
  const protectedDirectory = path.dirname(operating.getInitReportPath());
  const extensionModule = forAcl ? createAclBaselineExtensionModule() : require('./industrial-certification-baseline-extension.v2.cjs');
  const baselineExtension = extensionOverride === undefined
    ? loadOptionalBaselineExtension({ directory: protectedDirectory, expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID', rawEnv), extensionModule })
    : extensionOverride;

  operating.assertOperatingBaselineContract(operationalBaseline.document);
  operating.assertInitializationReport({
    report: initReport.document,
    reportFileSha256: initReport.fileSha256,
    baseline,
    baselineFileSha256,
    candidateReport: candidateArtifact.document,
    candidateArtifactFileSha256: candidateArtifact.fileSha256,
    expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID', rawEnv),
    protectedDirectory: path.dirname(operating.getInitReportPath()),
  });

  const evidence = operationalBaseline.document.transitionEvidence;
  if (evidence.initializationReportFileSha256 !== initReport.fileSha256 ||
      evidence.initializationReportPayloadSha256 !== initReport.document.artifactSeal?.payloadSha256 ||
      evidence.initializationPlanSha256 !== initReport.document.planSha256 ||
      evidence.initializationTarget?.instanceId !== initReport.document.target?.instanceId ||
      evidence.initializationTarget?.database !== initReport.document.target?.database ||
      evidence.candidateFileSha256 !== candidateArtifact.fileSha256 ||
      evidence.candidatePayloadSha256 !== candidateArtifact.document.artifactSeal?.payloadSha256) {
    throw new Error('Committed initialization evidence is not bound to the sealed operating baseline.');
  }

  const reportFingerprintDiff = compareFingerprint(initReport.document.afterV3, operationalBaseline.document.operatingFingerprint);
  if (reportFingerprintDiff.length) throw new Error(`Sealed operating baseline differs from initialization v3 evidence (${reportFingerprintDiff.join('; ')}).`);

  let liveHistoricalV2 = null;
  if (baselineExtension) liveHistoricalV2 = await fingerprintHistoricalV2(client, baseline);
  const liveFingerprint = await fingerprintCandidateV3(client);
  const baselineVerification = assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2,
    liveCandidateV3: liveFingerprint,
    operatingBaseline: operationalBaseline.document,
    baselineExtension,
    expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID', rawEnv),
    extensionModule,
  });
  if (baselineExtension) {
    const liveHistoricalRows = await extensionModule.readRowHashSnapshots(client, MASTER_DATA_TABLES, {
      historical: true,
      historicalBaseline: baseline,
    });
    assertExtensionHistoricalRowHashes(liveHistoricalRows, baselineExtension.document || baselineExtension);
  }
  return {
    liveFingerprint,
    liveHistoricalV2,
    operationalBaseline: operationalBaseline.document,
    baselineExtension,
    approvedFingerprint: baselineVerification.approvedFingerprint,
    approvedBaselineSource: baselineVerification.source,
  };
}

async function runAcl(client, baseline) {
  const area = await resolveWarehouseArea(client);
  // Narrow the earlier order grant: these fields are set by UPDATE, not INSERT.
  // This is transactional and restricted to the QA runtime role.
  await client.query('REVOKE INSERT (resolved_by,qr_code_id,resolved_at) ON TABLE public.consumption_orders FROM traceflow_test_disposable_app');
  const v8 = require('./industrial-run12-fixture-extension.v8.cjs');
  const v4 = require('./industrial-role-baseline-extension.v4.cjs');
  const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
  const v8Path = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial', v8.FILE);
  const v5Path = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial', v5.FILE);
  if (fs.existsSync(`${v8Path}.pending`)) throw new Error('A pending industrial baseline transition requires inspection.');
  if (fs.existsSync(`${v5Path}.pending`)) throw new Error('A pending industrial baseline transition requires inspection.');
  const v8Chain = fs.existsSync(v8Path) ? v8.readV8({ expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID') }) : null;
  const v5Chain = !v8Chain && fs.existsSync(v5Path) ? v5.readV5({ expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID') }) : null;
  const v4Path = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial', v4.FILE);
  const v4Chain = !v8Chain && !v5Chain && fs.existsSync(v4Path) ? v4.readV4({ expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID') }) : null;
  const verifyV4 = v4Chain && require('./prepare-run16-global-approver.v4.cjs').assertLiveV4;
  const verifyV5 = v5Chain && require('../../../../e2e/industrial/industrial-global-setup.v5.cjs').assertLiveV5;
  const verifyV8 = v8Chain && require('../../../../e2e/industrial/industrial-global-setup.v8.cjs').assertLiveV8;
  const operatingChain = v8Chain || v5Chain || v4Chain;
  const operatingEvidence = operatingChain ? (() => {
    const approvedFingerprint = operatingChain.document.after.operationalV3;
    return { approvedFingerprint, liveFingerprint: approvedFingerprint,
      operationalBaseline: { transitionEvidence: { historicalBaselineV2: operatingChain.document.before.historicalV2, preservation: { allOriginalRowsPreserved: true } } } };
  })() : await assertCurrentOperatingBaseline(client, process.env, undefined, { forAcl: true });
  if (verifyV8) await verifyV8(client, process.env, v8Chain, { exactAcl: false });
  if (verifyV5) await verifyV5(client, process.env, v5Chain, { exactAcl: false });
  if (verifyV4) await verifyV4(client, process.env, v4Chain, { exactAcl: false });
  const candidateBefore = operatingEvidence.liveFingerprint;
  const sequences = await resolvedSequences(client);
  // Narrow any earlier table-level receipt grant to the exact fields used by
  // the receipt workflow before validating the runtime ACL allowlist.
  await client.query('REVOKE INSERT ON TABLE public.inventory_movements FROM traceflow_test_disposable_app');
  const beforeAcl = await assertRuntimeAcl(client, sequences);
  for (const table of EFFECTIVE_ACL_PLAN.select) await client.query(`GRANT SELECT ON TABLE public.${table} TO traceflow_test_disposable_app`);
  for (const table of EFFECTIVE_ACL_PLAN.insert) await client.query(`GRANT INSERT ON TABLE public.${table} TO traceflow_test_disposable_app`);
  for (const table of EFFECTIVE_ACL_PLAN.update) await client.query(`GRANT UPDATE ON TABLE public.${table} TO traceflow_test_disposable_app`);
  for (const [table, columns] of Object.entries(EFFECTIVE_ACL_PLAN.selectColumns)) {
    await client.query(`GRANT SELECT (${columns.join(',')}) ON TABLE public.${table} TO traceflow_test_disposable_app`);
  }
  for (const [table, columns] of Object.entries(EFFECTIVE_ACL_PLAN.insertColumns)) {
    await client.query(`GRANT INSERT (${columns.join(',')}) ON TABLE public.${table} TO traceflow_test_disposable_app`);
  }
  for (const [table, columns] of Object.entries(EFFECTIVE_ACL_PLAN.updateColumns)) {
    await client.query(`GRANT UPDATE (${columns.join(',')}) ON TABLE public.${table} TO traceflow_test_disposable_app`);
  }
  for (const sequence of sequences) await client.query(`GRANT USAGE ON SEQUENCE ${sequence} TO traceflow_test_disposable_app`);
  const afterAcl = await assertRuntimeAcl(client, sequences, { after: true });
  if (verifyV8) await verifyV8(client, process.env, v8Chain);
  if (verifyV5) await verifyV5(client, process.env, v5Chain);
  if (verifyV4) await verifyV4(client, process.env, v4Chain);
  const candidateAfter = await fingerprintCandidateV3(client);
  const candidateDiff = compareFingerprint(candidateAfter, candidateBefore);
  const operatingDiff = compareFingerprint(candidateAfter, operatingEvidence.approvedFingerprint);
  if (candidateDiff.length || operatingDiff.length) {
    throw new Error(`ACL refused: Master Data changed during the ACL transaction (${[...candidateDiff, ...operatingDiff].join('; ')}).`);
  }
  await assertTarget(client);
  return {
    mode:'acl', areaId:area.id, beforeAcl, afterAcl,
    historicalFingerprint:operatingEvidence.operationalBaseline.transitionEvidence.historicalBaselineV2.globalMasterDataSha256,
    historicalRowsPreserved:operatingEvidence.operationalBaseline.transitionEvidence.preservation?.allOriginalRowsPreserved === true,
    candidateFingerprint:candidateAfter.globalMasterDataSha256,
    committed:true,
  };
}
async function runRbac(client, baseline) {
  const area = await resolveWarehouseArea(client);
  const transition = require('./verify-fingerprint-transition');
  const extensionModule = require('./industrial-certification-baseline-extension.v2.cjs');
  const baselineExtension = loadOptionalBaselineExtension({
    directory: transition.getProtectedDirectory(),
    expectedInstanceId: requiredEnv('DB_TEST_INSTANCE_ID'),
    extensionModule,
  });
  let historicalBefore;
  let historicalBaselineForRbac = baseline;
  let candidateBefore;
  if (baselineExtension) {
    const current = await assertCurrentOperatingBaseline(client, process.env, baselineExtension);
    historicalBefore = current.liveHistoricalV2;
    historicalBaselineForRbac = current.baselineExtension.document.extensionEvidence.historicalV2.after;
    candidateBefore = current.liveFingerprint;
  } else {
    historicalBefore = await fingerprintHistoricalV2(client, baseline);
    const historicalBeforeDiff = compareFingerprint(historicalBefore, baseline);
    if (historicalBeforeDiff.length) throw new Error(`RBAC refused: historical v2 baseline mismatch (${historicalBeforeDiff.join('; ')}).`);
    candidateBefore = await fingerprintCandidateV3(client);
    const candidateArtifactRef = loadCandidateFingerprintArtifact(baseline);
    assertCandidateFingerprintPinned(candidateBefore, candidateArtifactRef.report, baseline, candidateArtifactRef.baselineFileSha256);
  }
  const roles = await client.query(`SELECT id, code, area_id, subarea_id, is_active, deleted_at FROM public.roles WHERE code='ADMIN_ALM' ORDER BY id FOR UPDATE`);
  const roleRows = roles.rows.filter((row) => Number(row.area_id) === Number(area.id) && row.subarea_id == null && row.is_active && row.deleted_at == null);
  if (roles.rowCount !== 1 || roleRows.length !== 1) throw new Error('Expected one active ADMIN_ALM bound to the resolved ALMACEN area.');
  const role = roleRows[0];
  const permissions = await client.query(`SELECT id, code, module FROM public.permissions WHERE code=ANY($1::text[]) ORDER BY code,id FOR UPDATE`, [ALLOWED_PERMISSION_CODES]);
  if (permissions.rowCount !== ALLOWED_PERMISSION_CODES.length) throw new Error('One or more authorized permission definitions are missing or duplicated.');
  const allRoleLinksBefore = await client.query('SELECT role_id,permission_id FROM public.role_permissions ORDER BY role_id,permission_id');
  const roleLinksBefore = allRoleLinksBefore.rows.filter((row) => Number(row.role_id) === Number(role.id));
  const missing = permissions.rows.filter((row) => !roleLinksBefore.rows.some((link) => Number(link.permission_id) === Number(row.id)));
  for (const permission of missing) {
    await client.query(`INSERT INTO public.role_permissions (role_id, permission_id, created_at, updated_at) VALUES ($1,$2,NOW(),NOW())`, [role.id, permission.id]);
  }
  const historicalAfter = await fingerprintHistoricalV2(client, baseline);
  const historicalDiff = compareFingerprint(historicalAfter, historicalBaselineForRbac, { allowRbacDelta: true });
  if (historicalDiff.length) throw new Error(`RBAC refused: non-allowlisted historical v2 Master Data delta (${historicalDiff.join('; ')}).`);
  const candidateAfter = await fingerprintCandidateV3(client);
  const candidateDiff = compareFingerprint(candidateAfter, candidateBefore, { allowRbacDelta: true });
  if (candidateDiff.length) throw new Error(`RBAC refused: non-allowlisted v3 candidate delta (${candidateDiff.join('; ')}).`);
  const allRoleLinksAfter = await client.query('SELECT role_id,permission_id FROM public.role_permissions ORDER BY role_id,permission_id');
  const expectedPairs = new Set(allRoleLinksBefore.rows.map((row) => `${row.role_id}:${row.permission_id}`));
  for (const permission of missing) expectedPairs.add(`${role.id}:${permission.id}`);
  const actualPairs = new Set(allRoleLinksAfter.rows.map((row) => `${row.role_id}:${row.permission_id}`));
  if (actualPairs.size !== expectedPairs.size || [...expectedPairs].some((pair) => !actualPairs.has(pair))) {
    throw new Error('RBAC delta exceeded exact ADMIN_ALM permission links; transaction rolled back.');
  }
  const actualLinks = await client.query(`SELECT p.code FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=$1 ORDER BY p.code`, [role.id]);
  const added = missing.map((row) => row.code).sort();
  const candidate = candidateAfter.globalMasterDataSha256;
  return { mode: 'rbac', areaId: area.id, roleId: role.id, approvedPermissionCodes: ALLOWED_PERMISSION_CODES,
    addedLinks: added, candidateFingerprint: candidate, historicalFingerprint: historicalAfter.globalMasterDataSha256,
    totalMasterRows: candidateAfter.totalMasterRows,
    currentAdminAlmPermissionCodes: actualLinks.rows.map((row) => row.code),
    committed: false };
}

async function main() {
  const mode = process.argv[2];
  const commitRequested = process.argv.slice(3).includes('--commit');
  if (!['acl','rbac'].includes(mode)) throw new Error('Usage: node apply-admin.js <acl|rbac>.');
  const config = connectionConfig();
  const baseline = loadBaseline();
  const client = new Client(config);
  let inTransaction = false;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    inTransaction = true;
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
    await assertTarget(client);
    await lockFingerprintedTables(client, mode);
    const output = mode === 'acl' ? await runAcl(client, baseline) : await runRbac(client, baseline);
    if (mode === 'acl') {
      if (commitRequested) {
        await client.query('COMMIT');
        inTransaction = false;
        output.committed = true;
      } else {
        await client.query('ROLLBACK');
        inTransaction = false;
        output.committed = false;
        output.requiresExplicitCommit = true;
      }
    } else {
      const expected = String(process.env.TRACEFLOW_QA_RBAC_EXPECTED_CANDIDATE_SHA256 || '').trim().toLowerCase();
      if (!commitRequested || !/^[a-f0-9]{64}$/.test(expected) || expected !== output.candidateFingerprint) {
        await client.query('ROLLBACK');
        inTransaction = false;
        output.committed = false;
        output.requiresExplicitCandidateFingerprint = true;
      } else {
        await client.query('COMMIT');
        inTransaction = false;
        output.committed = true;
      }
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => {});
    process.stderr.write(`QA industrial admin failed closed (${error.code || 'CHECK_FAILED'}): ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    if (client._connected) await client.end().catch(() => {});
  }
}

if (require.main === module) main();

module.exports = { TARGET, AUTHORIZED_QA_TARGETS, ALLOWED_PERMISSION_CODES, FINGERPRINT_VERSION, MASTER_DATA_TABLES, ACL_PLAN, RUN16_ACL_PLAN, AUXILIARY_READ_ACL_PLAN, ORDER_WORKFLOW_ACL_PLAN, MIX_ACL_PLAN, EFFECTIVE_ACL_PLAN, RUNTIME_READ_ONLY_TABLES, RUNTIME_AUTH_UPDATE_COLUMNS, expectedRuntimeTablePrivileges, mergeAclPlans, validateAclPlan, connectionConfig, openTargetConnection, loadBaseline, compareFingerprint, assertCandidateFingerprintPinned, loadCandidateFingerprintArtifact, fingerprint, fingerprintHistoricalV2, fingerprintCandidateV3,
  classifyConnectionFailure, validateHbaPolicyAttestation, readHbaPolicyAttestation, validateConnectionHandshakeResults, assertEffectiveConnectionIsolation, assertTarget, resolveWarehouseArea,
  assertRuntimeAcl, resolvedSequences, runAcl, runRbac, lockFingerprintedTables,
  loadOptionalBaselineExtension, assertLiveFingerprintAgainstApprovedBaseline, assertExtensionHistoricalRowHashes, assertCurrentOperatingBaseline, createAclBaselineExtensionModule };
