'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');
const admin = require('./apply-admin');
const {
  FINGERPRINT_VERSION,
  MASTER_DATA_TABLES,
  HISTORICAL_BASELINE_REFERENCE,
  assertExpectedMasterTables,
  assertRequiredFingerprintColumns,
  buildCandidateFingerprintReport,
} = require('../master-data-fingerprint');

const CREDENTIAL_KEYS = Object.freeze([
  'APP_ENV',
  'DB_TEST_PROFILE',
  'DB_TEST_NAME',
  'DB_TEST_HOST',
  'DB_TEST_PORT',
  'DB_TEST_USER',
  'DB_TEST_INSTANCE_ID',
  'DB_TEST_PASSWORD',
  'TRACEFLOW_DISPOSABLE_MIGRATOR_USER',
  'TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD',
]);
const CANDIDATE_FILE_NAME = 'master-data-transition-v3.candidate.json';
const READ_ONLY_TRANSACTION_SQL = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');
let protectedEnvForErrorRedaction = null;

function redactCredentialValues(message, protectedEnv = protectedEnvForErrorRedaction) {
  let sanitized = String(message || 'Fingerprint transition verification failed.');
  for (const key of ['DB_TEST_PASSWORD', 'TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD']) {
    const secret = protectedEnv?.[key];
    if (secret) sanitized = sanitized.split(secret).join('[redacted]');
  }
  return sanitized;
}

function parseProtectedConfig(contents) {
  const allowed = new Set(CREDENTIAL_KEYS);
  const values = Object.create(null);
  for (const line of String(contents).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || !allowed.has(match[1])) continue;
    const [, key] = match;
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      const error = new Error(`Protected industrial configuration repeats ${key}.`);
      error.code = 'INDUSTRIAL_CONFIG_DUPLICATE_KEY';
      throw error;
    }
    let value = match[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (!value.trim()) {
      const error = new Error(`Protected industrial configuration has an empty ${key}.`);
      error.code = 'INDUSTRIAL_CONFIG_VALUE_MISSING';
      throw error;
    }
    values[key] = value;
  }
  const missing = CREDENTIAL_KEYS.filter((key) => !values[key]);
  if (missing.length) {
    const error = new Error(`Protected industrial configuration is missing: ${missing.join(', ')}.`);
    error.code = 'INDUSTRIAL_CONFIG_VALUE_MISSING';
    throw error;
  }
  return values;
}

function getProtectedDirectory(localAppData = process.env.LOCALAPPDATA) {
  if (!localAppData) {
    const error = new Error('LOCALAPPDATA is required to locate protected industrial QA artifacts.');
    error.code = 'PROTECTED_DIRECTORY_UNAVAILABLE';
    throw error;
  }
  return path.join(localAppData, 'TraceFlow', 'qa-industrial');
}

function loadProtectedConfig(directory = getProtectedDirectory()) {
  const configPath = path.join(directory, 'industrial-admin.env');
  const values = parseProtectedConfig(fs.readFileSync(configPath, 'utf8'));
  admin.connectionConfig(values);
  if (values.DB_TEST_USER !== admin.TARGET.runtime || values.TRACEFLOW_DISPOSABLE_MIGRATOR_USER !== admin.TARGET.migrator) {
    const error = new Error('Protected industrial roles do not match the authorized runtime and migrator.');
    error.code = 'INDUSTRIAL_CONFIG_TARGET_MISMATCH';
    throw error;
  }
  protectedEnvForErrorRedaction = values;
  return values;
}

function loadPinnedBaseline(directory = getProtectedDirectory()) {
  const baselinePath = path.join(directory, 'master-data-baseline.json');
  const bytes = fs.readFileSync(baselinePath);
  const fileSha256 = HASH(bytes);
  if (fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256) {
    const error = new Error('Private historical baseline SHA-256 differs from its pinned reference.');
    error.code = 'HISTORICAL_BASELINE_FILE_MISMATCH';
    throw error;
  }
  const baseline = JSON.parse(bytes.toString('utf8'));
  if (baseline.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      baseline.database !== admin.TARGET.database ||
      baseline.masterTablesEvaluated !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated ||
      baseline.tables?.length !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated ||
      baseline.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      baseline.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256) {
    const error = new Error('Private historical baseline metadata differs from its pinned reference.');
    error.code = 'HISTORICAL_BASELINE_METADATA_MISMATCH';
    throw error;
  }
  return { baseline, fileSha256, baselinePath };
}

function quoteIdentifier(identifier) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(identifier))) {
    const error = new Error(`Unsafe identifier in fingerprint contract: ${identifier}.`);
    error.code = 'MASTER_DATA_IDENTIFIER_INVALID';
    throw error;
  }
  return `"${identifier}"`;
}

async function readPublicTables(client) {
  const result = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name"
  );
  const existing = new Set(result.rows.map((row) => row.table_name));
  assertExpectedMasterTables(existing, MASTER_DATA_TABLES);
  return existing;
}

async function readTableColumns(client, table) {
  const result = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
    [table]
  );
  return new Set(result.rows.map((row) => row.column_name));
}

async function fingerprintUsingContracts(client, contracts, version) {
  const existing = await readPublicTables(client);
  const tables = [];
  for (const contract of contracts) {
    if (!existing.has(contract.table)) {
      const error = new Error(`Required master table missing: ${contract.table}.`);
      error.code = 'MASTER_DATA_TABLES_MISSING';
      throw error;
    }
    const physicalColumns = await readTableColumns(client, contract.table);
    assertRequiredFingerprintColumns(contract, physicalColumns);
    const selectedColumns = contract.immutableCols;
    const orderColumns = contract.orderBy.split(',').map((column) => column.trim());
    const sql = `SELECT ${selectedColumns.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(contract.table)} ORDER BY ${orderColumns.map((column) => `${quoteIdentifier(column)} ASC`).join(', ')}`;
    const result = await client.query(sql);
    const canonicalRows = result.rows.map((row) => {
      const canonical = {};
      for (const column of selectedColumns) {
        const value = row[column];
        canonical[column] = value instanceof Date ? value.toISOString() : value;
      }
      return canonical;
    });
    tables.push({
      table: contract.table,
      category: contract.category,
      exists: true,
      rowCount: result.rowCount,
      protectedColumns: [...selectedColumns],
      sha256: HASH(Buffer.from(JSON.stringify(canonicalRows), 'utf8')),
    });
  }
  const totalMasterRows = tables.reduce((sum, table) => sum + table.rowCount, 0);
  const globalMasterDataSha256 = HASH(Buffer.from(JSON.stringify(tables.map(({ table, rowCount, sha256 }) => ({ table, rowCount, sha256 }))), 'utf8'));
  return {
    fingerprintVersion: version,
    generatedAt: new Date().toISOString(),
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    totalPublicTables: existing.size,
    masterTablesEvaluated: tables.length,
    totalMasterRows,
    globalMasterDataSha256,
    tables,
  };
}

async function fingerprintHistoricalV2(client, baseline) {
  if (!baseline || baseline.fingerprintVersion !== 2 || baseline.tables?.length !== MASTER_DATA_TABLES.length) {
    const error = new Error('Pinned historical v2 baseline with all 30 tables is required.');
    error.code = 'HISTORICAL_BASELINE_INVALID';
    throw error;
  }
  const definitions = new Map(MASTER_DATA_TABLES.map((definition) => [definition.table, definition]));
  const seen = new Set();
  const contracts = baseline.tables.map((table) => {
    const definition = definitions.get(table.table);
    if (!definition || seen.has(table.table) || !Array.isArray(table.protectedColumns) || table.protectedColumns.length === 0) {
      const error = new Error(`Historical baseline column contract is invalid for ${table.table}.`);
      error.code = 'HISTORICAL_BASELINE_INVALID';
      throw error;
    }
    seen.add(table.table);
    return { ...definition, immutableCols: table.protectedColumns };
  });
  const missing = MASTER_DATA_TABLES.map(({ table }) => table).filter((table) => !seen.has(table));
  if (missing.length) {
    const error = new Error(`Historical baseline lacks tables: ${missing.join(', ')}.`);
    error.code = 'HISTORICAL_BASELINE_INVALID';
    throw error;
  }
  return fingerprintUsingContracts(client, contracts, 2);
}

async function fingerprintCandidateV3(client) {
  return fingerprintUsingContracts(client, MASTER_DATA_TABLES, FINGERPRINT_VERSION);
}

function compareHistoricalProjection(actual, baseline) {
  const differences = admin.compareFingerprint(actual, baseline);
  if (actual.totalMasterRows !== baseline.totalMasterRows) differences.push('historical v2 total rows differ');
  return {
    matches: differences.length === 0,
    differences,
    observedGlobalSha256: actual.globalMasterDataSha256,
    observedTotalMasterRows: actual.totalMasterRows,
  };
}

function compareCandidateArtifact(candidate, artifactCandidate) {
  const differences = admin.compareFingerprint(candidate, artifactCandidate);
  return {
    matches: differences.length === 0,
    differences,
    observedGlobalSha256: candidate.globalMasterDataSha256,
    expectedGlobalSha256: artifactCandidate.globalMasterDataSha256,
  };
}

function candidateArtifactPath(directory = getProtectedDirectory()) {
  return path.join(directory, CANDIDATE_FILE_NAME);
}

function candidateArtifactPayloadHash(report) {
  const payload = { ...report };
  delete payload.artifactSeal;
  return HASH(Buffer.from(JSON.stringify(payload), 'utf8'));
}

function verifyCandidateArtifactSeal(report) {
  return report?.artifactSeal?.algorithm === 'sha256'
    && report.artifactSeal.payloadSha256 === candidateArtifactPayloadHash(report);
}

function assertCandidateArtifactContract(report, baseline, baselineFileSha256) {
  if (!verifyCandidateArtifactSeal(report)) {
    const error = new Error('Pinned v3 candidate artifact seal is invalid.');
    error.code = 'CANDIDATE_ARTIFACT_SEAL_MISMATCH';
    throw error;
  }
  if (report.fingerprintContract?.candidateVersion !== FINGERPRINT_VERSION ||
      report.historicalBaselineVerification?.matches !== true ||
      report.historicalBaselineVerification?.baselineFileSha256 !== baselineFileSha256 ||
      report.historicalBaselineVerification?.originalGlobalSha256 !== baseline.globalMasterDataSha256 ||
      report.historicalBaselineVerification?.observedGlobalSha256 !== baseline.globalMasterDataSha256 ||
      report.historicalBaselineVerification?.originalTotalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      report.historicalBaselineVerification?.observedTotalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      report.historicalBaselineVerification?.comparison?.identical !== true ||
      report.historicalBaselineVerification?.comparison?.changedTablesCount !== 0 ||
      report.historicalBaselineVerification?.comparison?.totalMasterRowsMatch !== true ||
      report.candidateEligible !== true) {
    const error = new Error('Pinned v3 candidate artifact does not match the certified v2 baseline transition.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }

  const expectedColumns = new Map(MASTER_DATA_TABLES.map(({ table, immutableCols }) => [table, immutableCols]));
  const canonicalSubareas = MASTER_DATA_TABLES.find(({ table }) => table === 'subareas')?.immutableCols || [];
  if (!canonicalSubareas.includes('nomenclature') || canonicalSubareas.includes('code')) {
    const error = new Error('The current v3 fingerprint contract must use subareas.nomenclature as canonical.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  const candidateTables = report.candidateFingerprint?.tables || [];
  if (candidateTables.length !== MASTER_DATA_TABLES.length || candidateTables.some((table) =>
    !expectedColumns.has(table.table) || JSON.stringify(table.protectedColumns) !== JSON.stringify(expectedColumns.get(table.table)))) {
    const error = new Error('Pinned v3 candidate artifact columns differ from the complete fingerprint contract.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  const historicalColumns = new Map((report.historicalBaselineVerification.tables || [])
    .map((table) => [table.table, table.columnsVerified]));
  const historicalTables = report.historicalBaselineVerification.tables || [];
  if (historicalTables.length !== baseline.tables.length || baseline.tables.some((table) => {
    const observed = historicalTables.find((entry) => entry.table === table.table);
    return !observed || observed.rowCount !== table.rowCount || observed.originalSha256 !== table.sha256 ||
      observed.observedSha256 !== table.sha256 ||
      JSON.stringify(historicalColumns.get(table.table)) !== JSON.stringify(table.protectedColumns);
  })) {
    const error = new Error('Pinned artifact does not list the exact protectedColumns from the historical baseline.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  const candidateFingerprint = report.candidateFingerprint;
  if (candidateFingerprint?.fingerprintVersion !== FINGERPRINT_VERSION ||
      candidateFingerprint.database !== admin.TARGET.database || candidateFingerprint.host !== admin.TARGET.host ||
      Number(candidateFingerprint.port) !== admin.TARGET.port ||
      candidateFingerprint.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      !Array.isArray(candidateFingerprint.tables) || candidateFingerprint.tables.length !== MASTER_DATA_TABLES.length ||
      candidateFingerprint.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      candidateFingerprint.tables.some((table, index) => table.table !== MASTER_DATA_TABLES[index].table ||
        table.rowCount !== baseline.tables[index].rowCount ||
        JSON.stringify(table.protectedColumns) !== JSON.stringify(MASTER_DATA_TABLES[index].immutableCols))) {
    const error = new Error('Pinned v3 candidate does not match the complete 30-table contract and historical row counts.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  const target = report.targetVerification;
  if (target?.database !== admin.TARGET.database || target?.host !== admin.TARGET.host ||
      Number(target?.port) !== admin.TARGET.port || target?.marker !== admin.TARGET.marker ||
      target?.identityAclHbaAndGuardsVerified !== true || target?.readOnlyTransaction !== true) {
    const error = new Error('Pinned v3 candidate is not bound to the authorized industrial target and verified read-only guard.');
    error.code = 'CANDIDATE_ARTIFACT_TARGET_MISMATCH';
    throw error;
  }
  const expectedTransition = buildCandidateFingerprintReport(baseline, report.candidateFingerprint, {
    comparison: { identical: true },
    observed: { tables: [] },
  }, baselineFileSha256);
  if (JSON.stringify(expectedTransition.fingerprintContract.contractDifferences) !==
      JSON.stringify(report.fingerprintContract.contractDifferences)) {
    const error = new Error('Pinned v3 candidate contract differences do not match the recomputed transition.');
    error.code = 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH';
    throw error;
  }
  return true;
}

function assertPinnedHistoricalBaselineMetadata(baseline, baselineFileSha256) {
  const requiredTables = MASTER_DATA_TABLES.map(({ table }) => table);
  if (baselineFileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      baseline?.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      baseline?.masterTablesEvaluated !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated ||
      baseline?.tables?.length !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated ||
      baseline?.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      baseline?.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      baseline.tables.some((table, index) => table.table !== requiredTables[index] ||
        !Number.isSafeInteger(table.rowCount) || table.rowCount < 0 ||
        !/^[a-f0-9]{64}$/i.test(String(table.sha256 || '')) ||
        !Array.isArray(table.protectedColumns) || table.protectedColumns.length === 0 ||
        new Set(table.protectedColumns).size !== table.protectedColumns.length) ||
      baseline.tables.reduce((sum, table) => sum + table.rowCount, 0) !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows) {
    const error = new Error('Pinned historical v2 baseline does not match the immutable 30-table, 187-row reference.');
    error.code = 'HISTORICAL_BASELINE_METADATA_MISMATCH';
    throw error;
  }
  return true;
}

function assertCandidateArtifactTargetInstance(report, expectedInstanceId) {
  const actual = report?.targetVerification?.instanceId;
  if (!expectedInstanceId || actual !== expectedInstanceId) {
    const error = new Error('Pinned v3 candidate instance ID does not match the protected industrial configuration.');
    error.code = 'CANDIDATE_ARTIFACT_INSTANCE_MISMATCH';
    throw error;
  }
  return true;
}

function writeCandidateArtifact(report, directory = getProtectedDirectory()) {
  if (!fs.statSync(directory).isDirectory()) {
    const error = new Error('Protected industrial QA artifact path is not a directory.');
    error.code = 'PROTECTED_DIRECTORY_INVALID';
    throw error;
  }
  const file = candidateArtifactPath(directory);
  const sealed = {
    ...report,
    artifactSeal: {
      algorithm: 'sha256',
      payloadSha256: candidateArtifactPayloadHash(report),
    },
  };
  const bytes = Buffer.from(`${JSON.stringify(sealed, null, 2)}\n`, 'utf8');
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return { file, fileSha256: HASH(bytes) };
}

function assertApprovedExtensionFingerprints({ liveHistoricalV2, liveCandidateV3, extensionArtifact, expectedInstanceId } = {}) {
  const document = extensionArtifact?.document || extensionArtifact;
  if (!document || (expectedInstanceId && document.target?.instanceId !== expectedInstanceId)) {
    const error = new Error('Verified extension chain is not bound to the protected industrial instance.');
    error.code = 'EXTENSION_CHAIN_INSTANCE_MISMATCH';
    throw error;
  }
  const historical = document.extensionEvidence?.historicalV2?.after;
  const historicalDifferences = admin.compareFingerprint(liveHistoricalV2, historical);
  if (historicalDifferences.length) {
    const error = new Error(`Live historical v2 differs from the preserved extension chain: ${historicalDifferences.join('; ')}.`);
    error.code = 'EXTENSION_CHAIN_HISTORICAL_MISMATCH';
    error.differences = historicalDifferences;
    throw error;
  }
  const chainReader = require('./industrial-certification-baseline-extension.v2.cjs');
  chainReader.assertLiveFingerprintMatchesExtension(liveCandidateV3, extensionArtifact);
  return true;
}

function assertApprovedExtensionHistoricalRows(liveRows, extensionArtifact) {
  const document = extensionArtifact?.document || extensionArtifact;
  const tables = document?.extensionEvidence?.historicalV2?.after?.tables;
  if (!(liveRows instanceof Map) || liveRows.size !== MASTER_DATA_TABLES.length || tables?.length !== MASTER_DATA_TABLES.length) {
    const error = new Error('Live and sealed extension history must contain all protected row snapshots.');
    error.code = 'EXTENSION_CHAIN_ROW_HASH_MISMATCH';
    throw error;
  }
  const expected = new Map(tables.map((table) => [table.table, table.rowHashes]));
  for (const { table } of MASTER_DATA_TABLES) {
    if (JSON.stringify(liveRows.get(table)) !== JSON.stringify(expected.get(table))) {
      const error = new Error(`Live historical row hashes differ from the sealed extension chain at ${table}.`);
      error.code = 'EXTENSION_CHAIN_ROW_HASH_MISMATCH';
      throw error;
    }
  }
  return true;
}

async function runTransitionVerification({ directory = getProtectedDirectory() } = {}) {
  const protectedEnv = loadProtectedConfig(directory);
  const { baseline, fileSha256: baselineFileSha256 } = loadPinnedBaseline(directory);
  const extensionChain = require('./industrial-certification-baseline-extension.v2.cjs').readAndVerifyExtensionChain({
    localDataDir: path.resolve(directory, '..', '..'),
    expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
  });
  const client = new Client(admin.connectionConfig(protectedEnv));
  let transactionOpen = false;
  try {
    await client.connect();
    await client.query(READ_ONLY_TRANSACTION_SQL);
    transactionOpen = true;
    await admin.assertTarget(client, protectedEnv);
    const historical = await fingerprintHistoricalV2(client, baseline);
    if (extensionChain) {
      const candidate = await fingerprintCandidateV3(client);
      assertApprovedExtensionFingerprints({
        liveHistoricalV2: historical,
        liveCandidateV3: candidate,
        extensionArtifact: extensionChain,
        expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      });
      const chainReader = require('./industrial-certification-baseline-extension.v2.cjs');
      const liveRows = await chainReader.readRowHashSnapshots(client, MASTER_DATA_TABLES, { historical: true, historicalBaseline: baseline });
      assertApprovedExtensionHistoricalRows(liveRows, extensionChain);
      await client.query('ROLLBACK');
      transactionOpen = false;
      return { report: null, output: null, extensionChain, candidateFingerprint: candidate.globalMasterDataSha256,
        baselineArtifactRewritten: false, chainVerified: true };
    }
    const historicalComparison = compareHistoricalProjection(historical, baseline);
    if (!historicalComparison.matches) {
      const error = new Error(`Historical v2 projection does not match the pinned baseline: ${historicalComparison.differences.join('; ')}.`);
      error.code = 'HISTORICAL_V2_BASELINE_MISMATCH';
      throw error;
    }
    const candidate = await fingerprintCandidateV3(client);
    const historicalVerification = {
      comparison: {
        identical: historicalComparison.matches,
        baselineFingerprintVersion: baseline.fingerprintVersion,
        currentFingerprintVersion: historical.fingerprintVersion,
        baselineGlobalSha256: baseline.globalMasterDataSha256,
        currentGlobalSha256: historical.globalMasterDataSha256,
        changedTablesCount: historicalComparison.differences.length,
        changedTables: historicalComparison.differences,
        totalMasterRowsMatch: historical.totalMasterRows === baseline.totalMasterRows,
      },
      observed: historical,
    };
    const report = buildCandidateFingerprintReport(baseline, candidate, historicalVerification, baselineFileSha256);
    report.targetVerification = {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      marker: admin.TARGET.marker,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      identityAclHbaAndGuardsVerified: true,
      readOnlyTransaction: true,
    };
    report.candidateEligible = historicalComparison.matches;
    await client.query('ROLLBACK');
    transactionOpen = false;
    const output = writeCandidateArtifact(report, directory);
    return { report, output };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    const safeError = new Error(redactCredentialValues(error.message, protectedEnv));
    safeError.code = error.code;
    safeError.differences = error.differences;
    throw safeError;
  } finally {
    if (client._connected) await client.end().catch(() => {});
  }
}

if (require.main === module) {
  if (process.argv.slice(2).length) {
    process.stderr.write('Fingerprint transition verifier does not support command-line modes.\n');
    process.exitCode = 2;
  } else runTransitionVerification().then(({ report, output, extensionChain }) => {
    if (!report) {
      process.stdout.write(`${JSON.stringify({ extensionChainVersion: extensionChain?.chainVersion,
        chainVerified: true, baselineArtifactRewritten: false }, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify({
      candidateArtifact: output.file,
      candidateArtifactSha256: output.fileSha256,
      historicalBaselineMatches: report.historicalBaselineVerification.matches,
      candidateEligible: report.candidateEligible,
      candidateFingerprintVersion: report.fingerprintContract.candidateVersion,
      candidateGlobalSha256: report.candidateFingerprint.globalMasterDataSha256,
    }, null, 2)}\n`);
    if (!report.candidateEligible) process.exitCode = 1;
  }).catch((error) => {
    process.stderr.write(`Fingerprint transition verifier failed closed (${error.code || 'CHECK_FAILED'}): ${redactCredentialValues(error.message)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  CANDIDATE_FILE_NAME,
  READ_ONLY_TRANSACTION_SQL,
  redactCredentialValues,
  parseProtectedConfig,
  getProtectedDirectory,
  loadProtectedConfig,
  loadPinnedBaseline,
  fingerprintHistoricalV2,
  fingerprintCandidateV3,
  compareHistoricalProjection,
  compareCandidateArtifact,
  candidateArtifactPath,
  candidateArtifactPayloadHash,
  verifyCandidateArtifactSeal,
  assertCandidateArtifactContract,
  assertPinnedHistoricalBaselineMetadata,
  assertCandidateArtifactTargetInstance,
  writeCandidateArtifact,
  assertApprovedExtensionFingerprints,
  assertApprovedExtensionHistoricalRows,
  runTransitionVerification,
};
