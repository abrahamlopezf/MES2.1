'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const admin = require('./apply-admin');
const initContract = require('./init-industrial-qa');
const transition = require('./verify-fingerprint-transition');
const {
  FINGERPRINT_VERSION,
  MASTER_DATA_TABLES,
  HISTORICAL_BASELINE_REFERENCE,
  assertRequiredFingerprintColumns,
  buildCandidateFingerprintReport,
} = require('../master-data-fingerprint');

const INIT_REPORT_FILE_NAME = 'initialization-report-20261214.json';
const OPERATING_BASELINE_FILE_NAME = 'master-data-baseline-v3-operational.json';
const OPERATING_BASELINE_FORMAT = 'traceflow-qa-industrial-operating-master-data-baseline';
const CANDIDATE_INSTANCE_BINDING_OMITTED_NOTE = 'Candidate artifact has no targetVerification.instanceId; initialization report binds the configured instanceId and candidate file/payload SHA-256, and init pinned the candidate after assertTarget before DML in the same transaction.';
const CANDIDATE_INSTANCE_BINDING_EMBEDDED_NOTE = 'Candidate artifact targetVerification.instanceId exactly matches the initialization report instanceId; candidate file/payload SHA-256 remain pinned.';
const INIT_ACTOR_CREDENTIAL_FILE_NAME = 'industrial-warehouse-admin.env';
const APPROVED_EXCLUSION_CATEGORIES = Object.freeze({
  familyClarification: 6,
  identityEvidenceRequired: 6,
  outOfScopeOtr: 2,
});
const APPROVED_EXCLUSION_ROW_CATEGORIES = Object.freeze({
  familyClarification: 'FAMILY_CLARIFICATION',
  identityEvidenceRequired: 'IDENTITY_EVIDENCE_REQUIRED',
  outOfScopeOtr: 'OUT_OF_SCOPE_OTR',
});
const EXCLUSION_ROW_CATEGORY_TO_SUMMARY = Object.freeze(Object.fromEntries(
  Object.entries(APPROVED_EXCLUSION_ROW_CATEGORIES).map(([summaryKey, rowCategory]) => [rowCategory, summaryKey])
));
const INSERT_TABLE_ALLOWLIST = Object.freeze([
  'roles', 'permissions', 'role_permissions', 'materials', 'material_codes',
  'material_families', 'material_units', 'material_locations', 'formulas', 'formula_ingredients', 'extrusoras_formulas',
]);
const READ_ONLY_TRANSACTION_SQL = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function isSha256(value) {
  return /^[a-f0-9]{64}$/i.test(String(value || ''));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameJson(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function assertPlanSealEvidence(report, target, packageEvidence) {
  const evidence = report.planSealEvidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
      HASH(Buffer.from(JSON.stringify(evidence), 'utf8')).toUpperCase() !== String(report.planSha256).toUpperCase() ||
      evidence.target !== admin.TARGET.database ||
      evidence.packageSha256?.toUpperCase() !== packageEvidence.sha256?.toUpperCase() ||
      evidence.manifestSha256?.toUpperCase() !== packageEvidence.manifestSha256?.toUpperCase() ||
      evidence.resolutionSha256?.toUpperCase() !== packageEvidence.resolutionSha256?.toUpperCase() ||
      evidence.familyReferenceSha256?.toUpperCase() !== packageEvidence.familyReferenceSha256?.toUpperCase() ||
      evidence.officialWorkbookSha256?.toUpperCase() !== packageEvidence.officialWorkbookSha256?.toUpperCase() ||
      evidence.formulaCatalogSha256?.toUpperCase() !== initContract.FORMULA_CATALOG_SHA256 ||
      evidence.packageRowCount !== 1077 || !sameJson(evidence.expectedDelta, report.expectedDelta) ||
      !sameJson(evidence.permissionCodes, initContract.PERMISSIONS.map(({ code }) => code)) ||
      evidence.adminActor?.username !== initContract.ADMIN_ACTOR.username ||
      evidence.adminActor?.role !== initContract.ADMIN_ACTOR.role ||
      evidence.adminActor?.area !== initContract.ADMIN_ACTOR.area ||
      evidence.adminActor?.credentialFile !== INIT_ACTOR_CREDENTIAL_FILE_NAME ||
      evidence.adminActor?.credentialPlanned !== true ||
      target?.database !== admin.TARGET.database) {
    fail('INIT_PLAN_SEAL_EVIDENCE_INVALID', 'Initialization plan seal does not bind the approved catalog, target, insert plan, and TEST_ONLY actor.');
  }
  return true;
}

function assertCatalogResolutionEvidence(catalogResolution, planEvidence) {
  const excluded = catalogResolution?.excludedInputRows;
  const categories = excluded?.categories;
  const rows = excluded?.rows;
  const categoryCounts = {};
  const rowRefs = new Set();
  if (!catalogResolution || catalogResolution.inputRows !== 1077 ||
      catalogResolution.sourceRowsVerifiedByResolution !== 1077 ||
      excluded?.manifestSha256?.toUpperCase() !== initContract.APPROVED_MANIFEST_SHA256 ||
      excluded?.resolutionSha256?.toUpperCase() !== initContract.APPROVED_RESOLUTION_SHA256 || excluded?.count !== 14 ||
      !sameJson(categories, APPROVED_EXCLUSION_CATEGORIES) || !Array.isArray(rows) || rows.length !== 14) {
    fail('INIT_CATALOG_RESOLUTION_INVALID', 'Catalog evidence must bind all 1,077 source rows and the exact approved 14-row exclusion manifest.');
  }
  for (const row of rows) {
    const rowCategory = row?.category;
    const summaryKey = Object.hasOwn(EXCLUSION_ROW_CATEGORY_TO_SUMMARY, rowCategory)
      ? EXCLUSION_ROW_CATEGORY_TO_SUMMARY[rowCategory]
      : null;
    if (!row || typeof row.sourceRowRef !== 'string' || !row.sourceRowRef.trim() ||
        !summaryKey || rowRefs.has(row.sourceRowRef)) {
      fail('INIT_CATALOG_RESOLUTION_INVALID', 'Catalog exclusions contain an invalid, duplicate, or unapproved exception row.');
    }
    rowRefs.add(row.sourceRowRef);
    categoryCounts[summaryKey] = (categoryCounts[summaryKey] || 0) + 1;
  }
  const conflictCodes = catalogResolution.conflictCodes;
  const conflictCodeEntries = conflictCodes && typeof conflictCodes === 'object' && !Array.isArray(conflictCodes)
    ? Object.entries(conflictCodes)
    : null;
  const conflictCodeTotal = conflictCodeEntries?.reduce((sum, [code, count]) => {
    if (!code || !Number.isSafeInteger(count) || count < 0) return Number.NaN;
    return sum + count;
  }, 0);
  if (!sameJson(categoryCounts, APPROVED_EXCLUSION_CATEGORIES) ||
      !Number.isSafeInteger(catalogResolution.acceptedRows) || catalogResolution.acceptedRows < 0 ||
      !Number.isSafeInteger(catalogResolution.conflictsOmitted) || catalogResolution.conflictsOmitted < 0 ||
      !Array.isArray(catalogResolution.familyRowsOmitted) ||
      !Array.isArray(catalogResolution.optionalReferenceWarnings) ||
      catalogResolution.acceptedRows + catalogResolution.conflictsOmitted + catalogResolution.familyRowsOmitted.length !== 1077 ||
      conflictCodeTotal !== catalogResolution.conflictsOmitted ||
      catalogResolution.createsPlanned !== planEvidence.insertMaterials ||
      catalogResolution.updatesSkipped !== planEvidence.skipUpdates ||
      catalogResolution.unchanged !== planEvidence.unchanged ||
      catalogResolution.conflictsOmitted !== planEvidence.omittedConflictCount ||
      catalogResolution.importerWarnings?.count !== planEvidence.warnings ||
      catalogResolution.optionalReferenceWarnings?.length !== planEvidence.referenceWarnings ||
      catalogResolution.familyRowsOmitted?.length !== planEvidence.familyOmittedCount) {
    fail('INIT_CATALOG_RESOLUTION_INVALID', 'Catalog resolution counts differ from the independently sealed insert plan.');
  }
  return true;
}

function assertActorProvisioningEvidence(actorProvisioning, protectedDirectory) {
  const expectedCredentialPath = path.resolve(protectedDirectory, INIT_ACTOR_CREDENTIAL_FILE_NAME);
  if (!actorProvisioning || actorProvisioning.username !== initContract.ADMIN_ACTOR.username ||
      actorProvisioning.role !== initContract.ADMIN_ACTOR.role || actorProvisioning.area !== initContract.ADMIN_ACTOR.area ||
      actorProvisioning.credentialFile !== expectedCredentialPath || !isSha256(actorProvisioning.credentialSha256) ||
      actorProvisioning.verifiedAfterCommit !== true) {
    fail('INIT_ACTOR_PROVISIONING_INVALID', 'Initialization evidence does not prove the exact TEST_ONLY ADMIN_ALM actor and protected credential file.');
  }
  return true;
}

function candidateInstanceBindingNote(candidateReport, expectedInstanceId) {
  const targetVerification = candidateReport?.targetVerification;
  if (!targetVerification || !expectedInstanceId ||
      (Object.hasOwn(targetVerification, 'instanceId') && targetVerification.instanceId !== expectedInstanceId)) {
    fail('INIT_REPORT_CANDIDATE_MISMATCH', 'Candidate artifact instanceId, when present, must exactly match the sealed initialization report.');
  }
  return Object.hasOwn(targetVerification, 'instanceId')
    ? CANDIDATE_INSTANCE_BINDING_EMBEDDED_NOTE
    : CANDIDATE_INSTANCE_BINDING_OMITTED_NOTE;
}

function assertCandidateArtifactInstanceBinding(candidateReport, expectedInstanceId) {
  candidateInstanceBindingNote(candidateReport, expectedInstanceId);
  return true;
}

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function payloadHash(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return HASH(Buffer.from(JSON.stringify(payload), 'utf8'));
}

function verifyInitializationReportSeal(report) {
  return report?.artifactSeal?.algorithm === 'sha256' &&
    report.artifactSeal.payloadSha256 === payloadHash(report);
}

function operatingBaselinePayloadHash(document) {
  return payloadHash(document);
}

function sealOperatingBaseline(payload) {
  const document = { ...payload };
  delete document.artifactSeal;
  return {
    ...document,
    artifactSeal: { algorithm: 'sha256', payloadSha256: operatingBaselinePayloadHash(document) },
  };
}

function verifyOperatingBaselineSeal(document) {
  return document?.artifactSeal?.algorithm === 'sha256' &&
    document.artifactSeal.payloadSha256 === operatingBaselinePayloadHash(document);
}

function getInitReportPath(directory = transition.getProtectedDirectory()) {
  return path.join(directory, INIT_REPORT_FILE_NAME);
}

function getOperatingBaselinePath(directory = transition.getProtectedDirectory()) {
  return path.join(directory, OPERATING_BASELINE_FILE_NAME);
}

function readRegularFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('PROTECTED_ARTIFACT_INVALID', 'Protected QA evidence must be a regular file.');
  return fs.readFileSync(file);
}

function quoteIdentifier(identifier) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(identifier))) fail('MASTER_DATA_IDENTIFIER_INVALID', 'Unsafe identifier in historical fingerprint contract.');
  return `"${identifier}"`;
}

function validateRowHashes(rowHashes, expectedCount, label) {
  if (!Array.isArray(rowHashes) || rowHashes.length !== expectedCount || rowHashes.some((hash) => !isSha256(hash))) {
    fail('INIT_EVIDENCE_ROW_SNAPSHOT_INVALID', `${label} does not contain the exact SHA-256 row snapshot.`);
  }
  return rowHashes;
}

function tableColumns(table) {
  return table?.immutableCols || table?.protectedColumns;
}

function validateBaselineV2Snapshot(snapshot, baseline, baselineFileSha256) {
  transition.assertPinnedHistoricalBaselineMetadata(baseline, baselineFileSha256);
  if (!snapshot || snapshot.fileSha256 !== baselineFileSha256 ||
      snapshot.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      snapshot.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      snapshot.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      snapshot.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      !Array.isArray(snapshot.tables) || snapshot.tables.length !== MASTER_DATA_TABLES.length) {
    fail('INIT_EVIDENCE_BASELINE_MISMATCH', 'Initialization evidence does not pin the original v2 baseline metadata.');
  }
  for (let index = 0; index < MASTER_DATA_TABLES.length; index += 1) {
    const expected = baseline.tables[index];
    const reported = snapshot.tables[index];
    if (!reported || reported.table !== expected.table || reported.rowCount !== expected.rowCount ||
        reported.sha256 !== expected.sha256 ||
        JSON.stringify(tableColumns(reported)) !== JSON.stringify(expected.protectedColumns)) {
      fail('INIT_EVIDENCE_BASELINE_MISMATCH', `Initialization v2 snapshot differs from the pinned baseline at ${expected.table}.`);
    }
    validateRowHashes(reported.rowHashes, expected.rowCount, `Historical ${expected.table}`);
  }
  return true;
}

function hashCounts(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return counts;
}

function assertContainsMultiset(container, subset, table) {
  const available = hashCounts(container);
  for (const hash of subset) {
    const count = available.get(hash) || 0;
    if (count < 1) fail('INIT_ORIGINAL_ROW_MISSING', `An original v2 row is absent from ${table}.`);
    available.set(hash, count - 1);
  }
  return [...available.values()].reduce((sum, value) => sum + value, 0);
}

function validateDeltaAndAfterV2(report, baseline) {
  const expectedDelta = report.expectedDelta;
  const deltas = report.preservation?.tableDeltas;
  const afterV2 = report.afterV2;
  if (report.preservation?.allOriginalRowsPreserved !== true || !Array.isArray(deltas) ||
      deltas.length !== MASTER_DATA_TABLES.length || afterV2?.fingerprintVersion !== 2 ||
      afterV2?.masterTablesEvaluated !== MASTER_DATA_TABLES.length || !Array.isArray(afterV2.tables) ||
      afterV2.tables.length !== MASTER_DATA_TABLES.length || !Number.isSafeInteger(afterV2.totalMasterRows)) {
    fail('INIT_EVIDENCE_PRESERVATION_INVALID', 'Initialization report lacks verified insert-only v2 preservation evidence.');
  }
  if (!expectedDelta || typeof expectedDelta !== 'object' || Array.isArray(expectedDelta) ||
      Object.entries(expectedDelta).some(([table, count]) => !INSERT_TABLE_ALLOWLIST.includes(table) ||
        !Number.isSafeInteger(count) || count < 0)) {
    fail('INIT_EVIDENCE_DELTA_INVALID', 'Initialization delta is outside the fixed insert-only table allowlist.');
  }
  const expectedByTable = new Map(Object.entries(expectedDelta));
  const baselineByTable = new Map(baseline.tables.map((table) => [table.table, table]));
  let observedTotal = 0;
  for (let index = 0; index < MASTER_DATA_TABLES.length; index += 1) {
    const contract = MASTER_DATA_TABLES[index];
    const before = baselineByTable.get(contract.table);
    const after = afterV2.tables[index];
    const delta = deltas[index];
    const expectedInserted = expectedByTable.get(contract.table) || 0;
    if (!after || after.table !== contract.table || delta?.table !== contract.table ||
        !Number.isSafeInteger(after.rowCount) || after.rowCount < before.rowCount ||
        after.rowCount !== before.rowCount + expectedInserted ||
        delta.beforeRows !== before.rowCount || delta.afterRows !== after.rowCount ||
        delta.insertedRows !== expectedInserted || delta.beforeSha256 !== before.sha256 ||
        delta.afterSha256 !== after.sha256 || !isSha256(after.sha256) ||
        JSON.stringify(tableColumns(after)) !== JSON.stringify(before.protectedColumns)) {
      fail('INIT_EVIDENCE_DELTA_INVALID', `Initialization per-table delta is inconsistent at ${contract.table}.`);
    }
    validateRowHashes(after.rowHashes, after.rowCount, `Post-init ${contract.table}`);
    const extraRows = assertContainsMultiset(after.rowHashes, baselineRowHashes(report, contract.table), contract.table);
    if (extraRows !== expectedInserted ||
        (expectedInserted === 0 && after.sha256 !== before.sha256) ||
        (expectedInserted > 0 && after.sha256 === before.sha256)) {
      fail('INIT_EVIDENCE_PRESERVATION_INVALID', `Initialization changed protected historical rows outside its insert-only delta at ${contract.table}.`);
    }
    observedTotal += after.rowCount;
  }
  if (observedTotal !== afterV2.totalMasterRows ||
      observedTotal !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows + Object.values(expectedDelta).reduce((sum, count) => sum + count, 0)) {
    fail('INIT_EVIDENCE_DELTA_INVALID', 'Post-init historical row totals do not equal the pinned original plus the allowlisted inserts.');
  }
  const changeSetCounts = report.insertChangeSet?.counts;
  if (!changeSetCounts || Object.entries(changeSetCounts).some(([table, count]) =>
      !INSERT_TABLE_ALLOWLIST.includes(table) || !Number.isSafeInteger(count) || count < 0) ||
      INSERT_TABLE_ALLOWLIST.some((table) => (changeSetCounts[table] || 0) !== (expectedDelta[table] || 0))) {
    fail('INIT_EVIDENCE_DELTA_INVALID', 'Initialization insert change set does not match the table allowlist and verified row deltas.');
  }
  const permissionCodes = report.insertChangeSet?.permissionCodes;
  const approvedPermissionCodes = initContract.PERMISSIONS.map(({ code }) => code).sort();
  if (!Array.isArray(permissionCodes) || new Set(permissionCodes).size !== permissionCodes.length ||
      permissionCodes.length !== approvedPermissionCodes.length ||
      JSON.stringify([...permissionCodes].sort()) !== JSON.stringify(approvedPermissionCodes)) {
    fail('INIT_EVIDENCE_INSERT_SET_INVALID', 'Initialization permission codes must equal the exact approved set without duplicates.');
  }
  return true;
}

function baselineRowHashes(report, table) {
  const row = report.baselineV2.tables.find((entry) => entry.table === table);
  return row.rowHashes;
}

function assertInitializationReport({
  report,
  reportFileSha256,
  baseline,
  baselineFileSha256,
  candidateReport,
  candidateArtifactFileSha256,
  expectedInstanceId,
  protectedDirectory = transition.getProtectedDirectory(),
}) {
  if (!verifyInitializationReportSeal(report)) fail('INIT_REPORT_SEAL_MISMATCH', 'Private industrial initialization report seal is invalid.');
  if (!isSha256(reportFileSha256) || report.committed !== true || report.formatVersion !== 1 ||
      !isSha256(report.planSha256) || report.guardTriggersPreserved !== 60 ||
      (report.planSeal !== undefined && report.planSeal !== report.planSha256)) {
    fail('INIT_REPORT_CONTRACT_MISMATCH', 'Private industrial initialization report is not a committed, sealed v1 report.');
  }
  const target = report.target;
  if (target?.database !== admin.TARGET.database || target?.host !== admin.TARGET.host ||
      Number(target?.port) !== admin.TARGET.port || target?.migrator !== admin.TARGET.migrator ||
      target?.instanceId !== expectedInstanceId || target?.marker !== admin.TARGET.marker) {
    fail('INIT_REPORT_TARGET_MISMATCH', 'Initialization report target or instance differs from protected QA configuration.');
  }
  const packageEvidence = report.package;
  if (packageEvidence?.filename !== initContract.PACKAGE_NAME ||
      packageEvidence?.sha256?.toUpperCase() !== initContract.APPROVED_PACKAGE_SHA256 ||
      packageEvidence?.manifestSha256?.toUpperCase() !== initContract.APPROVED_MANIFEST_SHA256 ||
      packageEvidence?.resolutionSha256?.toUpperCase() !== initContract.APPROVED_RESOLUTION_SHA256 ||
      packageEvidence?.familyReferenceSha256?.toUpperCase() !== initContract.FAMILY_REFERENCE_SHA256 ||
      packageEvidence?.officialWorkbookSha256?.toUpperCase() !== initContract.OFFICIAL_WORKBOOK_SHA256 ||
      packageEvidence?.formulaCatalogSha256?.toUpperCase() !== initContract.FORMULA_CATALOG_SHA256 ||
      packageEvidence?.rowCount !== 1077) {
    fail('INIT_REPORT_PACKAGE_MISMATCH', 'Initialization package evidence differs from the approved package and manifests.');
  }
  assertPlanSealEvidence(report, target, packageEvidence);
  assertCatalogResolutionEvidence(report.catalogResolution, report.planSealEvidence);
  assertActorProvisioningEvidence(report.insertChangeSet?.actorProvisioning, protectedDirectory);
  if (report.transitionCandidateFileSha256 !== candidateArtifactFileSha256 ||
      report.transitionCandidatePayloadSha256 !== candidateReport?.artifactSeal?.payloadSha256 ||
      !isSha256(candidateArtifactFileSha256)) {
    fail('INIT_REPORT_CANDIDATE_MISMATCH', 'Initialization report is not bound to the sealed transition candidate.');
  }
  transition.assertCandidateArtifactContract(candidateReport, baseline, baselineFileSha256);
  assertCandidateArtifactInstanceBinding(candidateReport, expectedInstanceId);
  const transitionDifferences = candidateReport.fingerprintContract.contractDifferences;
  if (transitionDifferences.length !== 1 || transitionDifferences[0].table !== 'subareas' ||
      JSON.stringify(transitionDifferences[0].addedColumns) !== JSON.stringify(['nomenclature']) ||
      transitionDifferences[0].removedColumns.length !== 0) {
    fail('INIT_REPORT_CANDIDATE_MISMATCH', 'The pinned transition must add only the approved subareas.nomenclature column.');
  }
  validateBaselineV2Snapshot(report.baselineV2, baseline, baselineFileSha256);
  validateDeltaAndAfterV2(report, baseline);
  const afterV3 = report.afterV3;
  const candidateV3 = candidateReport.candidateFingerprint;
  const deltaByTable = new Map(Object.entries(report.expectedDelta || {}));
  if (afterV3?.fingerprintVersion !== FINGERPRINT_VERSION ||
      afterV3.database !== admin.TARGET.database || afterV3.host !== admin.TARGET.host ||
      Number(afterV3.port) !== admin.TARGET.port || afterV3.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      afterV3.tables?.length !== MASTER_DATA_TABLES.length ||
      afterV3.totalMasterRows !== report.afterV2.totalMasterRows || !isSha256(afterV3.globalMasterDataSha256)) {
    fail('INIT_REPORT_CANDIDATE_MISMATCH', 'Post-init v3 fingerprint metadata or target is invalid.');
  }
  for (let index = 0; index < MASTER_DATA_TABLES.length; index += 1) {
    const actual = afterV3.tables[index];
    const original = candidateV3.tables[index];
    const delta = deltaByTable.get(actual.table) || 0;
    if (actual.table !== original.table || actual.rowCount !== original.rowCount + delta ||
        JSON.stringify(actual.protectedColumns) !== JSON.stringify(MASTER_DATA_TABLES[index].immutableCols) ||
        !isSha256(actual.sha256) || (delta === 0 && actual.sha256 !== original.sha256) ||
        (delta > 0 && actual.sha256 === original.sha256)) {
      fail('INIT_REPORT_CANDIDATE_MISMATCH', `Post-init v3 fingerprint exceeds its sealed candidate and insert allowlist at ${MASTER_DATA_TABLES[index].table}.`);
    }
  }
  return true;
}

async function readHistoricalV2RowHashes(client, baseline) {
  const rowsByTable = new Map();
  for (const baselineTable of baseline.tables) {
    const definition = MASTER_DATA_TABLES.find(({ table }) => table === baselineTable.table);
    const columns = baselineTable.protectedColumns;
    const orderColumns = definition.orderBy.split(',').map((column) => column.trim());
    const physical = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
      [baselineTable.table]
    );
    assertRequiredFingerprintColumns({ ...definition, immutableCols: columns }, new Set(physical.rows.map(({ column_name }) => column_name)));
    const selectSql = columns.map(quoteIdentifier).join(', ');
    const orderSql = orderColumns.map((column) => `${quoteIdentifier(column)} ASC`).join(', ');
    const result = await client.query(`SELECT ${selectSql} FROM public.${quoteIdentifier(baselineTable.table)} ORDER BY ${orderSql}`);
    rowsByTable.set(baselineTable.table, result.rows.map((row) => {
      const canonical = {};
      for (const column of columns) {
        const value = row[column];
        canonical[column] = value instanceof Date ? value.toISOString() : value;
      }
      return HASH(Buffer.from(JSON.stringify(canonical), 'utf8'));
    }));
  }
  return rowsByTable;
}

function assertCurrentHistoricalRowsPreserved(report, currentRowHashesByTable) {
  for (const table of report.baselineV2.tables) {
    const actual = currentRowHashesByTable.get(table.table);
    const expectedAfter = report.afterV2.tables.find((entry) => entry.table === table.table);
    const expectedDelta = report.expectedDelta[table.table] || 0;
    if (!actual || JSON.stringify(actual) !== JSON.stringify(expectedAfter.rowHashes)) {
      fail('LIVE_INIT_EVIDENCE_MISMATCH', `Live v2 row snapshot differs from post-init evidence at ${table.table}.`);
    }
    const extras = assertContainsMultiset(actual, table.rowHashes, table.table);
    if (actual.length !== table.rowCount + expectedDelta || extras !== expectedDelta) {
      fail('LIVE_INIT_EVIDENCE_MISMATCH', `Live v2 rows do not preserve the exact original multiset and approved additions at ${table.table}.`);
    }
  }
  return true;
}

function assertLiveFingerprintsMatchInit(liveV2, liveV3, report) {
  const v2Differences = admin.compareFingerprint(liveV2, report.afterV2);
  if (v2Differences.length) fail('LIVE_INIT_EVIDENCE_MISMATCH', `Live v2 fingerprint differs from the sealed post-init report: ${v2Differences.join('; ')}.`);
  const v3Differences = admin.compareFingerprint(liveV3, report.afterV3);
  if (v3Differences.length) fail('LIVE_INIT_EVIDENCE_MISMATCH', `Live v3 fingerprint differs from the sealed post-init report: ${v3Differences.join('; ')}.`);
  return true;
}

function buildOperatingBaseline({ report, reportFileSha256, candidateReport, candidateArtifactFileSha256, liveV3, expectedInstanceId, sealedAt = new Date().toISOString() }) {
  return sealOperatingBaseline({
    format: OPERATING_BASELINE_FORMAT,
    formatVersion: 1,
    sealedAt,
    target: {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      marker: admin.TARGET.marker,
      migrator: admin.TARGET.migrator,
      instanceId: expectedInstanceId,
    },
    operatingFingerprint: jsonClone(liveV3),
    transitionEvidence: {
      candidateFileName: transition.CANDIDATE_FILE_NAME,
      candidateFileSha256: candidateArtifactFileSha256,
      candidatePayloadSha256: candidateReport.artifactSeal.payloadSha256,
      candidateTargetVerification: jsonClone(candidateReport.targetVerification),
      candidateInstanceBinding: candidateInstanceBindingNote(candidateReport, expectedInstanceId),
      transitionCandidateFingerprint: jsonClone(candidateReport.candidateFingerprint),
      transitionCandidateFingerprintContract: jsonClone(candidateReport.fingerprintContract),
      initializationReportFileName: INIT_REPORT_FILE_NAME,
      initializationReportFileSha256: reportFileSha256,
      initializationReportPayloadSha256: report.artifactSeal.payloadSha256,
      initializationTarget: jsonClone(report.target),
      initializationPlanSha256: report.planSha256,
      historicalBaselineV2: jsonClone(report.baselineV2),
      historicalAfterV2: jsonClone(report.afterV2),
      preservation: jsonClone(report.preservation),
      expectedDelta: jsonClone(report.expectedDelta),
      insertChangeSet: jsonClone(report.insertChangeSet),
      afterV3: jsonClone(report.afterV3),
    },
  });
}

function assertOperatingBaselineContract(document) {
  if (document?.format !== OPERATING_BASELINE_FORMAT || document.formatVersion !== 1 || !verifyOperatingBaselineSeal(document)) {
    fail('OPERATING_BASELINE_SEAL_MISMATCH', 'Operating baseline format or seal is invalid.');
  }
  const fingerprint = document.operatingFingerprint;
  const target = document.target;
  const evidence = document.transitionEvidence;
  const subareas = fingerprint?.tables?.find(({ table }) => table === 'subareas');
  const candidateTarget = evidence?.candidateTargetVerification;
  const historical = evidence?.historicalBaselineV2;
  const candidate = evidence?.transitionCandidateFingerprint;
  const candidateHasInstanceId = Object.hasOwn(candidateTarget || {}, 'instanceId');
  const expectedCandidateInstanceBinding = candidateHasInstanceId
    ? CANDIDATE_INSTANCE_BINDING_EMBEDDED_NOTE
    : CANDIDATE_INSTANCE_BINDING_OMITTED_NOTE;
  if (target?.database !== admin.TARGET.database || target?.host !== admin.TARGET.host ||
      Number(target?.port) !== admin.TARGET.port || target?.marker !== admin.TARGET.marker ||
      target?.migrator !== admin.TARGET.migrator ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(target?.instanceId || '')) ||
      fingerprint?.fingerprintVersion !== FINGERPRINT_VERSION ||
      fingerprint?.database !== target.database || fingerprint?.host !== target.host ||
      Number(fingerprint?.port) !== target.port || fingerprint?.tables?.length !== MASTER_DATA_TABLES.length ||
      fingerprint?.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      fingerprint?.totalMasterRows !== evidence?.afterV3?.totalMasterRows ||
      !isSha256(fingerprint?.globalMasterDataSha256) ||
      fingerprint?.tables?.some((table, index) => table.table !== MASTER_DATA_TABLES[index].table ||
        table.rowCount !== evidence.afterV3.tables[index].rowCount ||
        table.sha256 !== evidence.afterV3.tables[index].sha256 ||
        JSON.stringify(table.protectedColumns) !== JSON.stringify(MASTER_DATA_TABLES[index].immutableCols)) ||
      !subareas?.protectedColumns.includes('nomenclature') || subareas.protectedColumns.includes('code') ||
      evidence?.historicalBaselineV2?.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      evidence?.historicalBaselineV2?.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      evidence?.historicalBaselineV2?.fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      evidence?.historicalBaselineV2?.tables?.length !== MASTER_DATA_TABLES.length ||
      evidence?.historicalBaselineV2?.tables?.reduce((sum, table) => sum + table.rowCount, 0) !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      evidence?.historicalBaselineV2?.tables?.some((table, index) =>
        table.table !== MASTER_DATA_TABLES[index].table || !Array.isArray(table.rowHashes) ||
        table.rowHashes.length !== table.rowCount || table.rowHashes.some((rowHash) => !isSha256(rowHash)) ||
        !isSha256(table.sha256)) ||
      !isSha256(evidence?.initializationReportFileSha256) || !isSha256(evidence?.initializationReportPayloadSha256) ||
      !isSha256(evidence?.candidateFileSha256) || !isSha256(evidence?.candidatePayloadSha256) ||
      candidate?.fingerprintVersion !== FINGERPRINT_VERSION ||
      candidate?.masterTablesEvaluated !== MASTER_DATA_TABLES.length ||
      candidate?.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      candidate?.tables?.length !== MASTER_DATA_TABLES.length ||
      evidence?.candidateFileName !== transition.CANDIDATE_FILE_NAME ||
      evidence?.initializationReportFileName !== INIT_REPORT_FILE_NAME ||
      evidence?.candidateInstanceBinding !== expectedCandidateInstanceBinding ||
      !isSha256(evidence?.initializationPlanSha256) ||
      evidence?.initializationTarget?.instanceId !== target?.instanceId ||
      evidence?.initializationTarget?.database !== target?.database ||
      evidence?.initializationTarget?.host !== target?.host ||
      Number(evidence?.initializationTarget?.port) !== target?.port ||
      evidence?.initializationTarget?.migrator !== target?.migrator ||
      candidateTarget?.database !== target?.database || candidateTarget?.host !== target?.host ||
      Number(candidateTarget?.port) !== target?.port || candidateTarget?.marker !== target?.marker ||
      (candidateHasInstanceId && candidateTarget?.instanceId !== target?.instanceId) ||
      candidateTarget?.identityAclHbaAndGuardsVerified !== true ||
      candidateTarget?.readOnlyTransaction !== true ||
      !Array.isArray(evidence?.afterV3?.tables) || evidence.afterV3.tables.length !== MASTER_DATA_TABLES.length ||
      evidence.afterV3.fingerprintVersion !== FINGERPRINT_VERSION ||
      evidence.afterV3.database !== target.database || evidence.afterV3.host !== target.host ||
      Number(evidence.afterV3.port) !== target.port ||
      evidence.afterV3.totalMasterRows !== fingerprint.totalMasterRows ||
      evidence.afterV3.globalMasterDataSha256 !== fingerprint.globalMasterDataSha256 ||
      !isSha256(evidence?.afterV3?.globalMasterDataSha256)) {
    fail('OPERATING_BASELINE_CONTRACT_MISMATCH', 'Sealed operating baseline is not bound to the exact industrial target, v3 contract and v2/init evidence.');
  }
  transition.assertPinnedHistoricalBaselineMetadata({
    fingerprintVersion: historical.fingerprintVersion,
    masterTablesEvaluated: historical.masterTablesEvaluated,
    totalMasterRows: historical.totalMasterRows,
    globalMasterDataSha256: historical.globalMasterDataSha256,
    tables: historical.tables.map((table) => ({
      ...table,
      protectedColumns: table.immutableCols || table.protectedColumns,
    })),
  }, historical.fileSha256);
  const historicalBaselineContract = {
    fingerprintVersion: historical.fingerprintVersion,
    masterTablesEvaluated: historical.masterTablesEvaluated,
    totalMasterRows: historical.totalMasterRows,
    globalMasterDataSha256: historical.globalMasterDataSha256,
    tables: historical.tables.map((table) => ({
      table: table.table,
      rowCount: table.rowCount,
      sha256: table.sha256,
      protectedColumns: table.immutableCols || table.protectedColumns,
    })),
  };
  validateBaselineV2Snapshot(historical, historicalBaselineContract, historical.fileSha256);
  validateDeltaAndAfterV2({
    baselineV2: historical,
    afterV2: evidence.historicalAfterV2,
    preservation: evidence.preservation,
    expectedDelta: evidence.expectedDelta,
    insertChangeSet: evidence.insertChangeSet,
  }, historicalBaselineContract);
  for (let index = 0; index < MASTER_DATA_TABLES.length; index += 1) {
    const table = historical.tables[index];
    const canonicalColumns = MASTER_DATA_TABLES[index].immutableCols;
    const historicalColumns = tableColumns(table);
    const candidateTable = candidate.tables[index];
    const operatingTable = fingerprint.tables[index];
    const expectedDelta = evidence.expectedDelta?.[table.table] || 0;
    if (table.table !== MASTER_DATA_TABLES[index].table ||
        JSON.stringify(historicalColumns) !== JSON.stringify(
          canonicalColumns.filter((column) => !(table.table === 'subareas' && column === 'nomenclature'))
        ) ||
        candidateTable.table !== table.table || candidateTable.rowCount !== table.rowCount ||
        JSON.stringify(candidateTable.protectedColumns) !== JSON.stringify(canonicalColumns) ||
        operatingTable.rowCount !== candidateTable.rowCount + expectedDelta ||
        (expectedDelta === 0 && operatingTable.sha256 !== candidateTable.sha256)) {
      fail('OPERATING_BASELINE_CONTRACT_MISMATCH', `Sealed v2/v3 table lineage is invalid at ${table.table}.`);
    }
  }
  const baselineForContract = {
    fingerprintVersion: historical.fingerprintVersion,
    tables: historical.tables.map((table) => ({ table: table.table, protectedColumns: tableColumns(table) })),
  };
  const expectedTransition = buildCandidateFingerprintReport(baselineForContract, candidate, {
    comparison: { identical: true }, observed: { tables: [] },
  }, historical.fileSha256);
  if (JSON.stringify(expectedTransition.fingerprintContract.contractDifferences) !==
      JSON.stringify(evidence.transitionCandidateFingerprintContract?.contractDifferences) ||
      evidence.transitionCandidateFingerprintContract?.baselineVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      evidence.transitionCandidateFingerprintContract?.candidateVersion !== FINGERPRINT_VERSION) {
    fail('OPERATING_BASELINE_CONTRACT_MISMATCH', 'Transition candidate contract does not preserve the pinned v2 to v3 column lineage.');
  }
  const contractDifferences = evidence.transitionCandidateFingerprintContract.contractDifferences;
  if (contractDifferences.length !== 1 || contractDifferences[0].table !== 'subareas' ||
      JSON.stringify(contractDifferences[0].addedColumns) !== JSON.stringify(['nomenclature']) ||
      contractDifferences[0].removedColumns.length !== 0) {
    fail('OPERATING_BASELINE_CONTRACT_MISMATCH', 'Operating baseline candidate transition contains an unapproved column change.');
  }
  return true;
}

function writeOperatingBaselineOnce(document, directory = transition.getProtectedDirectory()) {
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) fail('PROTECTED_DIRECTORY_INVALID', 'Protected industrial QA artifact path is not a direct directory.');
  assertOperatingBaselineContract(document);
  const file = getOperatingBaselinePath(directory);
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
  return { file, fileSha256: HASH(bytes) };
}

function assertNoExtensionChainBeforeSeal(directory = transition.getProtectedDirectory(), { reader } = {}) {
  const readChain = reader || require('./industrial-certification-baseline-extension.v2.cjs').readAndVerifyExtensionChain;
  const chain = readChain({ localDataDir: path.resolve(directory, '..', '..') });
  if (chain) fail('OPERATING_BASELINE_ALREADY_EXTENDED', 'A verified TEST_ONLY extension already chains from the operating seal; the original operating baseline cannot be resealed.');
  return true;
}

async function runSealOperatingBaseline({ directory = transition.getProtectedDirectory() } = {}) {
  assertNoExtensionChainBeforeSeal(directory);
  const protectedEnv = transition.loadProtectedConfig(directory);
  let client;
  let transactionOpen = false;
  try {
    const { baseline, fileSha256: baselineFileSha256 } = transition.loadPinnedBaseline(directory);
    const candidateBytes = readRegularFile(transition.candidateArtifactPath(directory));
    const candidateReport = JSON.parse(candidateBytes.toString('utf8'));
    const candidateArtifactFileSha256 = HASH(candidateBytes);
    const initBytes = readRegularFile(getInitReportPath(directory));
    const initReport = JSON.parse(initBytes.toString('utf8'));
    const reportFileSha256 = HASH(initBytes);
    assertInitializationReport({
      report: initReport,
      reportFileSha256,
      baseline,
      baselineFileSha256,
      candidateReport,
      candidateArtifactFileSha256,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      protectedDirectory: directory,
    });

    client = await admin.openTargetConnection(protectedEnv);
    await client.query(READ_ONLY_TRANSACTION_SQL);
    transactionOpen = true;
    await admin.assertTarget(client, protectedEnv);
    const sequences = await admin.resolvedSequences(client);
    await admin.assertRuntimeAcl(client, sequences, { after: true });
    const currentV2 = await admin.fingerprintHistoricalV2(client, baseline);
    const currentRows = await readHistoricalV2RowHashes(client, baseline);
    assertCurrentHistoricalRowsPreserved(initReport, currentRows);
    const currentV3 = await admin.fingerprintCandidateV3(client);
    assertLiveFingerprintsMatchInit(currentV2, currentV3, initReport);
    await client.query('ROLLBACK');
    transactionOpen = false;
    await client.end();
    client = null;

    const document = buildOperatingBaseline({
      report: initReport,
      reportFileSha256,
      candidateReport,
      candidateArtifactFileSha256,
      liveV3: currentV3,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    });
    const output = writeOperatingBaselineOnce(document, directory);
    return { document, output };
  } catch (error) {
    if (transactionOpen && client?._connected) await client.query('ROLLBACK').catch(() => {});
    const safeError = new Error(transition.redactCredentialValues(error.message, protectedEnv));
    safeError.code = error.code;
    throw safeError;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
}

if (require.main === module) {
  if (process.argv.slice(2).length !== 1 || process.argv[2] !== '--seal-operating-baseline') {
    process.stderr.write('Usage: node seal-operating-baseline.js --seal-operating-baseline\n');
    process.exitCode = 2;
  } else {
    runSealOperatingBaseline().then(({ document, output }) => {
      process.stdout.write(`${JSON.stringify({
        operatingBaseline: output.file,
        operatingBaselineSha256: output.fileSha256,
        initializationReportSha256: document.transitionEvidence.initializationReportFileSha256,
        candidateFingerprintVersion: document.operatingFingerprint.fingerprintVersion,
        liveRows: document.operatingFingerprint.totalMasterRows,
        writeOnce: true,
      }, null, 2)}\n`);
    }).catch((error) => {
      process.stderr.write(`Operating baseline seal failed closed (${error.code || 'CHECK_FAILED'}): ${transition.redactCredentialValues(error.message)}\n`);
      process.exitCode = 1;
    });
  }
}

module.exports = {
  INIT_REPORT_FILE_NAME,
  OPERATING_BASELINE_FILE_NAME,
  OPERATING_BASELINE_FORMAT,
  CANDIDATE_INSTANCE_BINDING_OMITTED_NOTE,
  CANDIDATE_INSTANCE_BINDING_EMBEDDED_NOTE,
  INIT_ACTOR_CREDENTIAL_FILE_NAME,
  APPROVED_EXCLUSION_CATEGORIES,
  APPROVED_EXCLUSION_ROW_CATEGORIES,
  INSERT_TABLE_ALLOWLIST,
  READ_ONLY_TRANSACTION_SQL,
  payloadHash,
  verifyInitializationReportSeal,
  operatingBaselinePayloadHash,
  sealOperatingBaseline,
  verifyOperatingBaselineSeal,
  getInitReportPath,
  getOperatingBaselinePath,
  validateBaselineV2Snapshot,
  validateDeltaAndAfterV2,
  assertPlanSealEvidence,
  assertCatalogResolutionEvidence,
  assertActorProvisioningEvidence,
  assertCandidateArtifactInstanceBinding,
  candidateInstanceBindingNote,
  assertInitializationReport,
  assertContainsMultiset,
  assertCurrentHistoricalRowsPreserved,
  assertLiveFingerprintsMatchInit,
  readHistoricalV2RowHashes,
  buildOperatingBaseline,
  assertOperatingBaselineContract,
  writeOperatingBaselineOnce,
  assertNoExtensionChainBeforeSeal,
  runSealOperatingBaseline,
};
