const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  MASTER_DATA_TABLES,
  FINGERPRINT_VERSION,
  HISTORICAL_BASELINE_REFERENCE,
  assertExpectedMasterTables,
  assertRequiredFingerprintColumns,
  assertGeneralFingerprintCliOptions,
  compareFingerprints,
  buildCandidateFingerprintReport,
} = require('../src/scripts/master-data-fingerprint');
const transitionVerifier = require('../src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const operatingBaselineSealer = require('../src/scripts/qa-industrial-admin/seal-operating-baseline');
const admin = require('../src/scripts/qa-industrial-admin/apply-admin');
const initContract = require('../src/scripts/qa-industrial-admin/init-industrial-qa');

const testHash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function makeOperatingBaselineFixture() {
  const instanceId = '00000000-0000-4000-8000-000000000001';
  const protectedDirectory = path.join(os.tmpdir(), 'TraceFlow', 'qa-industrial-seal-test');
  const baselineTables = MASTER_DATA_TABLES.map((definition, index) => {
    const rowCount = index === 0 ? 158 : 1;
    const rowHashes = Array.from({ length: rowCount }, (_, row) => testHash(`original:${definition.table}:${row}`));
    return {
      table: definition.table,
      category: definition.category,
      exists: true,
      rowCount,
      protectedColumns: definition.immutableCols.filter((column) => !(definition.table === 'subareas' && column === 'nomenclature')),
      immutableCols: definition.immutableCols.filter((column) => !(definition.table === 'subareas' && column === 'nomenclature')),
      sha256: testHash(`baseline:${definition.table}`),
      rowHashes,
    };
  });
  const baseline = {
    fingerprintVersion: HISTORICAL_BASELINE_REFERENCE.fingerprintVersion,
    masterTablesEvaluated: HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    tables: baselineTables.map(({ rowHashes, immutableCols, ...table }) => table),
  };
  const candidate = {
    fingerprintVersion: FINGERPRINT_VERSION,
    generatedAt: '2026-12-14T00:00:00.000Z',
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: testHash('candidate-v3-global'),
    tables: MASTER_DATA_TABLES.map((definition) => {
      const base = baselineTables.find((item) => item.table === definition.table);
      return {
        table: definition.table,
        rowCount: base.rowCount,
        protectedColumns: [...definition.immutableCols],
        sha256: testHash(`candidate-v3:${definition.table}`),
      };
    }),
  };
  const historicalVerification = {
    comparison: { identical: true, changedTablesCount: 0, changedTables: [], totalMasterRowsMatch: true },
    observed: {
      totalMasterRows: baseline.totalMasterRows,
      globalMasterDataSha256: baseline.globalMasterDataSha256,
      tables: baseline.tables.map((table) => ({ ...table })),
    },
  };
  const candidateReport = buildCandidateFingerprintReport(
    baseline,
    candidate,
    historicalVerification,
    HISTORICAL_BASELINE_REFERENCE.fileSha256
  );
  candidateReport.candidateEligible = true;
  candidateReport.targetVerification = {
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    marker: admin.TARGET.marker,
    identityAclHbaAndGuardsVerified: true,
    readOnlyTransaction: true,
  };
  candidateReport.artifactSeal = {
    algorithm: 'sha256',
    payloadSha256: transitionVerifier.candidateArtifactPayloadHash(candidateReport),
  };
  const candidateArtifactFileSha256 = testHash('candidate artifact bytes');
  const allowedDataTables = ['materials', 'material_families', 'material_units', 'material_locations', 'formulas', 'formula_ingredients', 'extrusoras_formulas'];
  const changedTables = new Set(allowedDataTables);
  const expectedDelta = Object.fromEntries(allowedDataTables.map((table) => [table, 1]));
  const afterV2Tables = baselineTables.map((table) => {
    const inserted = changedTables.has(table.table) ? [testHash(`init inserted:${table.table}`)] : [];
    const rowHashes = [...table.rowHashes, ...inserted];
    const count = rowHashes.length;
    return {
      table: table.table,
      rowCount: count,
      sha256: inserted.length ? testHash(`after-v2:${table.table}`) : table.sha256,
      immutableCols: [...table.immutableCols],
      rowHashes,
    };
  });
  const afterV3Tables = candidate.tables.map((table) => ({
    ...table,
    rowCount: table.rowCount + (changedTables.has(table.table) ? 1 : 0),
    sha256: changedTables.has(table.table) ? testHash(`after-v3:${table.table}`) : table.sha256,
  }));
  const report = {
    formatVersion: 1,
    target: {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      migrator: admin.TARGET.migrator,
      marker: admin.TARGET.marker,
      instanceId,
    },
    baselineV2: {
      fileSha256: HISTORICAL_BASELINE_REFERENCE.fileSha256,
      globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
      fingerprintVersion: 2,
      masterTablesEvaluated: 30,
      totalMasterRows: 187,
      tables: baselineTables.map(({ table, rowCount, sha256, immutableCols, rowHashes }) => ({ table, rowCount, sha256, immutableCols, rowHashes })),
    },
    afterV2: {
      fingerprintVersion: 2,
      masterTablesEvaluated: 30,
      totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows + allowedDataTables.length,
      globalMasterDataSha256: testHash('after-v2-global'),
      tables: afterV2Tables,
    },
    preservation: {
      allOriginalRowsPreserved: true,
      verification: 'INSERT_ONLY plus 60 active guards; per-table rowCount delta exact, zero-delta hashes unchanged',
      tableDeltas: baselineTables.map((table) => {
        const after = afterV2Tables.find((item) => item.table === table.table);
        const insertedRows = changedTables.has(table.table) ? 1 : 0;
        return {
          table: table.table,
          beforeRows: table.rowCount,
          afterRows: after.rowCount,
          insertedRows,
          beforeSha256: table.sha256,
          afterSha256: after.sha256,
        };
      }),
    },
    expectedDelta,
    package: {
      filename: initContract.PACKAGE_NAME,
      sha256: initContract.APPROVED_PACKAGE_SHA256,
      manifestSha256: initContract.APPROVED_MANIFEST_SHA256,
      resolutionSha256: initContract.APPROVED_RESOLUTION_SHA256,
      familyReferenceSha256: initContract.FAMILY_REFERENCE_SHA256,
      officialWorkbookSha256: initContract.OFFICIAL_WORKBOOK_SHA256,
      formulaCatalogSha256: initContract.FORMULA_CATALOG_SHA256,
      rowCount: 1077,
    },
    insertChangeSet: {
      counts: expectedDelta,
      permissionCodes: ['inventory.receive', 'qr.generate', 'qr.create'],
      actorProvisioning: {
        username: initContract.ADMIN_ACTOR.username,
        role: initContract.ADMIN_ACTOR.role,
        area: initContract.ADMIN_ACTOR.area,
        credentialFile: path.resolve(protectedDirectory, operatingBaselineSealer.INIT_ACTOR_CREDENTIAL_FILE_NAME),
        credentialSha256: testHash('private credential bytes'),
        verifiedAfterCommit: true,
      },
    },
    catalogResolution: {
      inputRows: 1077,
      sourceRowsVerifiedByResolution: 1077,
      acceptedRows: 1077,
      createsPlanned: 0,
      updatesSkipped: 0,
      unchanged: 0,
      conflictsOmitted: 0,
      conflictCodes: {},
      importerWarnings: { count: 0, byCode: {} },
      optionalReferenceWarnings: [],
      familyRowsOmitted: [],
      excludedInputRows: {
        manifestSha256: initContract.APPROVED_MANIFEST_SHA256,
        resolutionSha256: initContract.APPROVED_RESOLUTION_SHA256,
        count: 14,
        categories: { familyClarification: 6, identityEvidenceRequired: 6, outOfScopeOtr: 2 },
        rows: [
          ...Array.from({ length: 6 }, (_, index) => ({ sourceRowRef: `Families!${index + 1}`, category: 'FAMILY_CLARIFICATION' })),
          ...Array.from({ length: 6 }, (_, index) => ({ sourceRowRef: `Identity!${index + 1}`, category: 'IDENTITY_EVIDENCE_REQUIRED' })),
          ...Array.from({ length: 2 }, (_, index) => ({ sourceRowRef: `OTR!${index + 1}`, category: 'OUT_OF_SCOPE_OTR' })),
        ],
      },
    },
    afterV3: {
      fingerprintVersion: FINGERPRINT_VERSION,
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      masterTablesEvaluated: 30,
      totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows + allowedDataTables.length,
      globalMasterDataSha256: testHash('after-v3-global'),
      tables: afterV3Tables,
    },
    transitionCandidateFileSha256: candidateArtifactFileSha256,
    transitionCandidatePayloadSha256: candidateReport.artifactSeal.payloadSha256,
    guardTriggersPreserved: 60,
    committed: true,
  };
  report.planSealEvidence = {
    target: admin.TARGET.database,
    packageSha256: initContract.APPROVED_PACKAGE_SHA256,
    manifestSha256: initContract.APPROVED_MANIFEST_SHA256,
    resolutionSha256: initContract.APPROVED_RESOLUTION_SHA256,
    familyReferenceSha256: initContract.FAMILY_REFERENCE_SHA256,
    officialWorkbookSha256: initContract.OFFICIAL_WORKBOOK_SHA256,
    formulaCatalogSha256: initContract.FORMULA_CATALOG_SHA256,
    packageRowCount: 1077,
    insertMaterials: 0,
    skipUpdates: 0,
    unchanged: 0,
    warnings: 0,
    omittedConflictCount: 0,
    familyOmittedCount: 0,
    referenceWarnings: 0,
    expectedDelta,
    permissionCodes: initContract.PERMISSIONS.map(({ code }) => code),
    adminActor: {
      username: initContract.ADMIN_ACTOR.username,
      role: initContract.ADMIN_ACTOR.role,
      area: initContract.ADMIN_ACTOR.area,
      credentialFile: operatingBaselineSealer.INIT_ACTOR_CREDENTIAL_FILE_NAME,
      credentialPlanned: true,
    },
  };
  report.planSha256 = crypto.createHash('sha256').update(JSON.stringify(report.planSealEvidence)).digest('hex').toUpperCase();
  report.artifactSeal = {
    algorithm: 'sha256',
    payloadSha256: operatingBaselineSealer.payloadHash(report),
  };
  const reportBytes = Buffer.from(JSON.stringify(report), 'utf8');
  return {
    baseline,
    baselineFileSha256: HISTORICAL_BASELINE_REFERENCE.fileSha256,
    candidateReport,
    candidateArtifactFileSha256,
    report,
    reportFileSha256: testHash(reportBytes),
    instanceId,
    currentRows: new Map(afterV2Tables.map((table) => [table.table, table.rowHashes])),
    currentV2: report.afterV2,
    currentV3: report.afterV3,
    protectedDirectory,
  };
}

test('fingerprint protects the physical extrusoras_formulas relation', () => {
  assert.ok(MASTER_DATA_TABLES.some(({ table }) => table === 'extrusoras_formulas'));
  assert.ok(!MASTER_DATA_TABLES.some(({ table }) => table === 'extruder_formulas'));
});

test('general fingerprint CLI refuses candidate artifact writing', () => {
  assert.throws(
    () => assertGeneralFingerprintCliOptions(['--candidate', 'baseline.json', 'candidate.json']),
    (error) => error.code === 'CANDIDATE_OUTPUT_REQUIRES_PROTECTED_VERIFIER'
      && /verificador QA industrial protegido/.test(error.message)
  );
});

test('fingerprint fails closed when any expected master table is missing', () => {
  assert.throws(
    () => assertExpectedMasterTables(['areas', 'extruders'], [{ table: 'areas' }, { table: 'extrusoras_formulas' }]),
    (error) => error.code === 'MASTER_DATA_TABLES_MISSING'
      && error.missingTables.includes('extrusoras_formulas')
  );
});

test('version 3 uses subareas.nomenclature as the canonical immutable column', () => {
  const subareas = MASTER_DATA_TABLES.find(({ table }) => table === 'subareas');
  assert.equal(FINGERPRINT_VERSION, 3);
  assert.ok(subareas.immutableCols.includes('nomenclature'));
  assert.ok(!subareas.immutableCols.includes('code'));
  const unsupportedDraftColumns = new Map([
    ['material_units', ['symbol', 'deleted_at']],
    ['suppliers', ['rfc']],
    ['tags', ['slug']],
    ['materials', ['unit_id']],
    ['production_boms', ['width_cm']],
    ['laminado_specification_materials', ['role']],
    ['globo_specification_materials', ['role']],
  ]);
  for (const [table, columns] of unsupportedDraftColumns) {
    const definition = MASTER_DATA_TABLES.find((entry) => entry.table === table);
    assert.ok(definition, `missing fingerprint definition for ${table}`);
    for (const column of columns) assert.ok(!definition.immutableCols.includes(column), `${table}.${column} is outside the authorized schema contract`);
  }
  assert.throws(
    () => assertRequiredFingerprintColumns(subareas, [
      'id', 'area_id', 'code', 'name', 'is_active',
    ]),
    (error) => error.code === 'MASTER_DATA_COLUMNS_MISSING'
      && error.table === 'subareas'
      && error.missingColumns.includes('nomenclature')
  );
});

test('fingerprint fails closed when an ordering column is missing', () => {
  assert.throws(
    () => assertRequiredFingerprintColumns(
      { table: 'ordered_table', immutableCols: ['id'], orderBy: 'id, missing_order_column' },
      ['id']
    ),
    (error) => error.code === 'MASTER_DATA_COLUMNS_MISSING'
      && error.table === 'ordered_table'
      && error.missingColumns.includes('missing_order_column')
  );
});

test('fingerprints with different schema versions cannot compare as identical', () => {
  const tables = [{ table: 'areas', rowCount: 1, sha256: 'same' }];
  const result = compareFingerprints(
    { fingerprintVersion: 1, tables, globalMasterDataSha256: 'same' },
    { fingerprintVersion: FINGERPRINT_VERSION, tables, globalMasterDataSha256: 'same' }
  );
  assert.equal(result.identical, false);
  assert.equal(result.baselineFingerprintVersion, 1);
  assert.equal(result.currentFingerprintVersion, FINGERPRINT_VERSION);
});

test('candidate report records only the approved nomenclature addition and verifies all historical columns separately', () => {
  const baselineTables = MASTER_DATA_TABLES.map((definition) => ({
    table: definition.table,
    category: definition.category,
    exists: true,
    rowCount: 1,
    protectedColumns: definition.immutableCols.filter((column) => !(definition.table === 'subareas' && column === 'nomenclature')),
    sha256: `historical-${definition.table}`,
  }));
  const baseline = {
    fingerprintVersion: 2,
    totalMasterRows: MASTER_DATA_TABLES.length,
    globalMasterDataSha256: 'historical-global',
    tables: baselineTables,
  };
  const observedHistorical = {
    ...baseline,
    tables: baselineTables.map((table) => ({ ...table, protectedColumns: [...table.protectedColumns] })),
  };
  const candidate = {
    fingerprintVersion: FINGERPRINT_VERSION,
    generatedAt: '2026-12-13T00:00:00.000Z',
    tables: MASTER_DATA_TABLES.map((definition) => ({
      table: definition.table,
      rowCount: 1,
      protectedColumns: [...definition.immutableCols],
      sha256: `candidate-${definition.table}`,
    })),
  };
  const historicalVerification = {
    comparison: compareFingerprints(baseline, observedHistorical),
    observed: observedHistorical,
  };

  const report = buildCandidateFingerprintReport(baseline, candidate, historicalVerification);
  assert.deepEqual(
    report.fingerprintContract.contractDifferences.map(({ table, addedColumns, removedColumns }) => ({
      table,
      addedColumns,
      removedColumns,
    })),
    [{ table: 'subareas', addedColumns: ['nomenclature'], removedColumns: [] }]
  );
  const subareasDiff = report.fingerprintContract.contractDifferences.find(({ table }) => table === 'subareas');
  assert.deepEqual(subareasDiff, {
    table: 'subareas',
    historicalProtectedColumns: ['id', 'area_id', 'name', 'is_active'],
    candidateProtectedColumns: ['id', 'area_id', 'nomenclature', 'name', 'is_active'],
    addedColumns: ['nomenclature'],
    removedColumns: [],
    reordered: false,
  });
  assert.equal(report.historicalBaselineVerification.matches, true);
  assert.deepEqual(
    report.historicalBaselineVerification.tables.find(({ table }) => table === 'subareas').columnsVerified,
    ['id', 'area_id', 'name', 'is_active']
  );
});

test('industrial preflight validates a sealed v3 candidate artifact without database access', () => {
  const baselineTables = MASTER_DATA_TABLES.map((definition, index) => ({
    table: definition.table,
    category: definition.category,
    exists: true,
    rowCount: index === 0 ? 158 : 1,
    protectedColumns: definition.immutableCols.filter((column) => !(definition.table === 'subareas' && column === 'nomenclature')),
    sha256: index.toString(16).padStart(64, '0'),
  }));
  const baseline = {
    fingerprintVersion: HISTORICAL_BASELINE_REFERENCE.fingerprintVersion,
    masterTablesEvaluated: HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    tables: baselineTables,
  };
  const candidate = {
    fingerprintVersion: FINGERPRINT_VERSION,
    generatedAt: '2026-12-14T00:00:00.000Z',
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: 'candidate-global',
    tables: MASTER_DATA_TABLES.map((definition) => ({
      table: definition.table,
      rowCount: baselineTables.find((table) => table.table === definition.table).rowCount,
      protectedColumns: [...definition.immutableCols],
      sha256: `candidate-${definition.table}`,
    })),
  };
  const historicalVerification = {
    comparison: { identical: true, changedTablesCount: 0, changedTables: [], totalMasterRowsMatch: true },
    observed: {
      totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
      globalMasterDataSha256: baseline.globalMasterDataSha256,
      tables: baselineTables.map((table) => ({ ...table, protectedColumns: [...table.protectedColumns] })),
    },
  };
  const report = buildCandidateFingerprintReport(
    baseline,
    candidate,
    historicalVerification,
    HISTORICAL_BASELINE_REFERENCE.fileSha256
  );
  report.candidateEligible = true;
  report.targetVerification = {
    database: admin.TARGET.database,
    host: admin.TARGET.host,
    port: admin.TARGET.port,
    marker: admin.TARGET.marker,
    instanceId: '00000000-0000-4000-8000-000000000001',
    identityAclHbaAndGuardsVerified: true,
    readOnlyTransaction: true,
  };
  report.artifactSeal = {
    algorithm: 'sha256',
    payloadSha256: transitionVerifier.candidateArtifactPayloadHash(report),
  };

  assert.equal(transitionVerifier.assertCandidateArtifactContract(
    report,
    baseline,
    HISTORICAL_BASELINE_REFERENCE.fileSha256
  ), true);
  const wrongHistoricalRows = structuredClone(baseline);
  wrongHistoricalRows.tables[0].rowCount += 1;
  assert.throws(
    () => transitionVerifier.assertPinnedHistoricalBaselineMetadata(
      wrongHistoricalRows,
      HISTORICAL_BASELINE_REFERENCE.fileSha256
    ),
    (error) => error.code === 'HISTORICAL_BASELINE_METADATA_MISMATCH'
  );
  const expectedInstanceId = '00000000-0000-4000-8000-000000000001';
  assert.equal(transitionVerifier.assertCandidateArtifactTargetInstance(report, expectedInstanceId), true);
  assert.throws(
    () => transitionVerifier.assertCandidateArtifactTargetInstance(
      report,
      '00000000-0000-4000-8000-000000000002'
    ),
    (error) => error.code === 'CANDIDATE_ARTIFACT_INSTANCE_MISMATCH'
  );
  assert.equal(admin.assertCandidateFingerprintPinned(
    candidate,
    report,
    baseline,
    HISTORICAL_BASELINE_REFERENCE.fileSha256
  ).candidateFingerprint, 'candidate-global');
  assert.throws(
    () => admin.assertCandidateFingerprintPinned(candidate, null, baseline, HISTORICAL_BASELINE_REFERENCE.fileSha256),
    (error) => error.code === 'CANDIDATE_ARTIFACT_MISSING'
  );
  assert.throws(
    () => admin.assertCandidateFingerprintPinned(
      { ...candidate, globalMasterDataSha256: 'changed-global' },
      report,
      baseline,
      HISTORICAL_BASELINE_REFERENCE.fileSha256
    ),
    (error) => error.code === 'CANDIDATE_ARTIFACT_STALE'
  );

  const changedContract = structuredClone(report);
  changedContract.fingerprintContract.contractDifferences[0].addedColumns = ['code'];
  changedContract.artifactSeal.payloadSha256 = transitionVerifier.candidateArtifactPayloadHash(changedContract);
  assert.throws(
    () => transitionVerifier.assertCandidateArtifactContract(
      changedContract,
      baseline,
      HISTORICAL_BASELINE_REFERENCE.fileSha256
    ),
    (error) => error.code === 'CANDIDATE_ARTIFACT_CONTRACT_MISMATCH'
  );
});

test('post-init sealing requires sealed init evidence, original v2 row multiset, and exact live fingerprints', () => {
  const fixture = makeOperatingBaselineFixture();
  assert.equal(operatingBaselineSealer.assertCandidateArtifactInstanceBinding(fixture.candidateReport, fixture.instanceId), true);
  const candidateWithInstanceId = structuredClone(fixture.candidateReport);
  candidateWithInstanceId.targetVerification.instanceId = fixture.instanceId;
  assert.equal(operatingBaselineSealer.assertCandidateArtifactInstanceBinding(candidateWithInstanceId, fixture.instanceId), true);
  const candidateWithWrongInstanceId = structuredClone(candidateWithInstanceId);
  candidateWithWrongInstanceId.targetVerification.instanceId = '00000000-0000-4000-8000-000000000002';
  assert.throws(
    () => operatingBaselineSealer.assertCandidateArtifactInstanceBinding(candidateWithWrongInstanceId, fixture.instanceId),
    (error) => error.code === 'INIT_REPORT_CANDIDATE_MISMATCH'
  );
  assert.equal(operatingBaselineSealer.verifyInitializationReportSeal(fixture.report), true);
  assert.equal(operatingBaselineSealer.assertInitializationReport({
    report: fixture.report,
    reportFileSha256: fixture.reportFileSha256,
    baseline: fixture.baseline,
    baselineFileSha256: fixture.baselineFileSha256,
    candidateReport: fixture.candidateReport,
    candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
    expectedInstanceId: fixture.instanceId,
    protectedDirectory: fixture.protectedDirectory,
  }), true);
  assert.equal(operatingBaselineSealer.assertCurrentHistoricalRowsPreserved(fixture.report, fixture.currentRows), true);
  assert.equal(operatingBaselineSealer.assertLiveFingerprintsMatchInit(
    fixture.currentV2,
    fixture.currentV3,
    fixture.report
  ), true);

  const rowMissing = new Map(fixture.currentRows);
  rowMissing.set('materials', fixture.currentRows.get('materials').slice(1));
  assert.throws(
    () => operatingBaselineSealer.assertCurrentHistoricalRowsPreserved(fixture.report, rowMissing),
    (error) => error.code === 'LIVE_INIT_EVIDENCE_MISMATCH'
  );
  const wrongDelta = structuredClone(fixture.report);
  wrongDelta.expectedDelta.roles = 1;
  assert.throws(
    () => operatingBaselineSealer.assertInitializationReport({
      report: wrongDelta,
      reportFileSha256: fixture.reportFileSha256,
      baseline: fixture.baseline,
      baselineFileSha256: fixture.baselineFileSha256,
      candidateReport: fixture.candidateReport,
      candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
      expectedInstanceId: fixture.instanceId,
      protectedDirectory: fixture.protectedDirectory,
    }),
    (error) => error.code === 'INIT_REPORT_SEAL_MISMATCH'
  );
  const wrongTarget = structuredClone(fixture.report);
  wrongTarget.target.instanceId = '00000000-0000-4000-8000-000000000002';
  wrongTarget.artifactSeal.payloadSha256 = operatingBaselineSealer.payloadHash(wrongTarget);
  assert.throws(
    () => operatingBaselineSealer.assertInitializationReport({
      report: wrongTarget,
      reportFileSha256: fixture.reportFileSha256,
      baseline: fixture.baseline,
      baselineFileSha256: fixture.baselineFileSha256,
      candidateReport: fixture.candidateReport,
      candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
      expectedInstanceId: fixture.instanceId,
      protectedDirectory: fixture.protectedDirectory,
    }),
    (error) => error.code === 'INIT_REPORT_TARGET_MISMATCH'
  );
  for (const permissionCodes of [
    ['inventory.receive', 'qr.generate'],
    ['inventory.receive', 'qr.generate', 'qr.create', 'qr.create'],
  ]) {
    const wrongPermissions = structuredClone(fixture.report);
    wrongPermissions.insertChangeSet.permissionCodes = permissionCodes;
    wrongPermissions.artifactSeal.payloadSha256 = operatingBaselineSealer.payloadHash(wrongPermissions);
    assert.throws(
      () => operatingBaselineSealer.assertInitializationReport({
        report: wrongPermissions,
        reportFileSha256: fixture.reportFileSha256,
        baseline: fixture.baseline,
        baselineFileSha256: fixture.baselineFileSha256,
        candidateReport: fixture.candidateReport,
        candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
        expectedInstanceId: fixture.instanceId,
        protectedDirectory: fixture.protectedDirectory,
      }),
      (error) => error.code === 'INIT_EVIDENCE_INSERT_SET_INVALID'
    );
  }
  const invalidReports = [
    ['target marker', (report) => { delete report.target.marker; }, 'INIT_REPORT_TARGET_MISMATCH'],
    ['formula catalog digest', (report) => { report.package.formulaCatalogSha256 = testHash('wrong formula catalog'); }, 'INIT_REPORT_PACKAGE_MISMATCH'],
    ['manifest source row count', (report) => { report.catalogResolution.sourceRowsVerifiedByResolution = 1076; }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['manifest digest', (report) => { report.catalogResolution.excludedInputRows.manifestSha256 = testHash('wrong manifest'); }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['resolution digest', (report) => { report.catalogResolution.excludedInputRows.resolutionSha256 = testHash('wrong resolution'); }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['manifest category', (report) => { report.catalogResolution.excludedInputRows.categories.outOfScopeOtr = 1; }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['manifest row enum', (report) => { report.catalogResolution.excludedInputRows.rows[0].category = 'familyClarification'; }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['manifest row distribution', (report) => { report.catalogResolution.excludedInputRows.rows[0].category = 'IDENTITY_EVIDENCE_REQUIRED'; }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['conflict code total', (report) => {
      report.catalogResolution.conflictsOmitted = 1;
      report.catalogResolution.acceptedRows = 1076;
    }, 'INIT_CATALOG_RESOLUTION_INVALID'],
    ['plan seal digest', (report) => { report.planSealEvidence.warnings = 1; }, 'INIT_PLAN_SEAL_EVIDENCE_INVALID'],
    ['actor identity', (report) => { report.insertChangeSet.actorProvisioning.username = 'unexpected_actor'; }, 'INIT_ACTOR_PROVISIONING_INVALID'],
    ['actor credential file', (report) => { report.insertChangeSet.actorProvisioning.credentialFile = path.join(fixture.protectedDirectory, 'other.env'); }, 'INIT_ACTOR_PROVISIONING_INVALID'],
    ['actor credential digest', (report) => { report.insertChangeSet.actorProvisioning.credentialSha256 = 'not-a-sha'; }, 'INIT_ACTOR_PROVISIONING_INVALID'],
  ];
  for (const [label, mutate, errorCode] of invalidReports) {
    const invalidReport = structuredClone(fixture.report);
    mutate(invalidReport);
    invalidReport.artifactSeal.payloadSha256 = operatingBaselineSealer.payloadHash(invalidReport);
    assert.throws(
      () => operatingBaselineSealer.assertInitializationReport({
        report: invalidReport,
        reportFileSha256: fixture.reportFileSha256,
        baseline: fixture.baseline,
        baselineFileSha256: fixture.baselineFileSha256,
        candidateReport: fixture.candidateReport,
        candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
        expectedInstanceId: fixture.instanceId,
        protectedDirectory: fixture.protectedDirectory,
      }),
      (error) => error.code === errorCode,
      label
    );
  }
});

test('v2 initialization delta allowlist is limited to actual master tables and approved insert relations', () => {
  for (const table of ['material_families', 'material_units', 'material_locations', 'formulas', 'formula_ingredients', 'extrusoras_formulas']) {
    assert.ok(MASTER_DATA_TABLES.some((definition) => definition.table === table), `${table} must be in the 30-table contract`);
    assert.ok(operatingBaselineSealer.INSERT_TABLE_ALLOWLIST.includes(table), `${table} must allow its approved init delta`);
  }
  for (const table of ['roles', 'permissions', 'role_permissions', 'materials', 'material_codes']) {
    assert.ok(operatingBaselineSealer.INSERT_TABLE_ALLOWLIST.includes(table));
  }
  for (const table of ['process_formulas', 'process_formula_items']) {
    assert.ok(!MASTER_DATA_TABLES.some((definition) => definition.table === table));
    assert.ok(!operatingBaselineSealer.INSERT_TABLE_ALLOWLIST.includes(table));
  }
});

test('operating baseline seals the post-init v3 state write-once', () => {
  const fixture = makeOperatingBaselineFixture();
  const document = operatingBaselineSealer.buildOperatingBaseline({
    report: fixture.report,
    reportFileSha256: fixture.reportFileSha256,
    candidateReport: fixture.candidateReport,
    candidateArtifactFileSha256: fixture.candidateArtifactFileSha256,
    liveV3: fixture.currentV3,
    expectedInstanceId: fixture.instanceId,
    sealedAt: '2026-12-14T08:30:00.000Z',
  });
  assert.equal(operatingBaselineSealer.verifyOperatingBaselineSeal(document), true);
  assert.equal(operatingBaselineSealer.assertOperatingBaselineContract(document), true);
  assert.equal(document.operatingFingerprint.totalMasterRows,
    HISTORICAL_BASELINE_REFERENCE.totalMasterRows + Object.values(fixture.report.expectedDelta).reduce((sum, count) => sum + count, 0));
  assert.equal(document.transitionEvidence.historicalBaselineV2.totalMasterRows, 187);
  assert.equal(document.transitionEvidence.initializationReportFileSha256, fixture.reportFileSha256);
  assert.equal(document.transitionEvidence.candidateInstanceBinding, operatingBaselineSealer.CANDIDATE_INSTANCE_BINDING_OMITTED_NOTE);
  assert.equal(document.operatingFingerprint.tables.length, 30);

  const embeddedCandidate = structuredClone(fixture.candidateReport);
  embeddedCandidate.targetVerification.instanceId = fixture.instanceId;
  embeddedCandidate.artifactSeal.payloadSha256 = transitionVerifier.candidateArtifactPayloadHash(embeddedCandidate);
  const embeddedDocument = operatingBaselineSealer.buildOperatingBaseline({
    report: fixture.report,
    reportFileSha256: fixture.reportFileSha256,
    candidateReport: embeddedCandidate,
    candidateArtifactFileSha256: testHash('candidate artifact with exact instance'),
    liveV3: fixture.currentV3,
    expectedInstanceId: fixture.instanceId,
    sealedAt: '2026-12-14T08:30:01.000Z',
  });
  assert.equal(operatingBaselineSealer.assertOperatingBaselineContract(embeddedDocument), true);
  assert.equal(embeddedDocument.transitionEvidence.candidateInstanceBinding, operatingBaselineSealer.CANDIDATE_INSTANCE_BINDING_EMBEDDED_NOTE);

  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-post-init-baseline-test-'));
  try {
    const first = operatingBaselineSealer.writeOperatingBaselineOnce(document, tempDirectory);
    const original = fs.readFileSync(first.file);
    assert.equal(first.file, path.join(tempDirectory, operatingBaselineSealer.OPERATING_BASELINE_FILE_NAME));
    assert.throws(
      () => operatingBaselineSealer.writeOperatingBaselineOnce(document, tempDirectory),
      (error) => error.code === 'EEXIST'
    );
    assert.deepEqual(fs.readFileSync(first.file), original);
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});

test('industrial fingerprint transition uses one repeatable-read read-only transaction', () => {
  assert.equal(
    transitionVerifier.READ_ONLY_TRANSACTION_SQL,
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
  );
});

test('transition verifier redacts runtime and migrator credentials from error text', () => {
  const raw = 'failed dummy_test_password and dummy_local_password';
  const sanitized = transitionVerifier.redactCredentialValues(raw, {
    DB_TEST_PASSWORD: 'dummy_test_password',
    TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD: 'dummy_local_password',
  });
  assert.equal(sanitized, 'failed [redacted] and [redacted]');
});
