'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const setup = require('./industrial-global-setup.cjs');
const baselineExtension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v1.cjs');
const baselineExtensionV2 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const baselineExtensionV3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const baselineExtensionV5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const baselineExtensionV6 = require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
const baselineExtensionV7 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
const baselineExtensionV8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const fingerprintTransition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const operatingBaselineContract = require('../../backend/src/scripts/qa-industrial-admin/seal-operating-baseline');
const { MASTER_DATA_TABLES, HISTORICAL_BASELINE_REFERENCE } = require('../../backend/src/scripts/master-data-fingerprint');

const instanceId = '123e4567-e89b-42d3-a456-426614174000';
const sha = (char) => char.repeat(64);

test('version resolver selects V8 after V6 and V7 ahead of its V8 parent, failing closed on pending chains', () => {
  const root = path.join('C:', 'protected', 'TraceFlow', 'qa-industrial');
  const p = name => path.join(root, name);
  const base = [
    p(baselineExtensionV6.FILE),
    p(baselineExtensionV5.FILE),
    p(require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs').FILE),
  ];
  const v8 = p(baselineExtensionV8.FILE), v7 = p(baselineExtensionV7.FILE);
  assert.equal(setup.resolveIndustrialBaselineVersion('C:\\protected', x => new Set([...base, v8]).has(x)), 8);
  assert.equal(setup.resolveIndustrialBaselineVersion('C:\\protected', x => new Set([...base, v8, v7]).has(x)), 7);
  assert.throws(() => setup.resolveIndustrialBaselineVersion('C:\\protected', x => new Set([...base, v7]).has(x)), /v8.*parent/i);
  assert.throws(() => setup.resolveIndustrialBaselineVersion('C:\\protected', x => new Set([...base, v8, `${v8}.pending`]).has(x)), /pending/i);
});

function fingerprintV3(postInit = true) {
  const tables = MASTER_DATA_TABLES.map((table, index) => ({
    table: table.table,
    category: table.category,
    exists: true,
    rowCount: index === 0 ? 158 : table.table === 'roles' && postInit ? 2 : 1,
    protectedColumns: [...table.immutableCols],
    sha256: sha('a'),
  }));
  return {
    fingerprintVersion: 3,
    generatedAt: '2026-12-14T08:00:00.000Z',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    totalPublicTables: 100,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: postInit ? 188 : 187,
    globalMasterDataSha256: sha('b'),
    tables,
  };
}

function sealedReport(overrides = {}) {
  const report = {
    formatVersion: 1,
    committed: true,
    guardTriggersPreserved: 60,
    planSha256: sha('c'),
    target: {
      database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1',
      port: 5432,
      marker: 'traceflow-qa-industrial-disposable-v1',
      migrator: 'traceflow_test_disposable_migrator',
      instanceId,
    },
    afterV2: { fingerprintVersion: 2, totalMasterRows: 188 },
    expectedDelta: { roles: 1 },
    transitionCandidateFileSha256: sha('d'),
    transitionCandidatePayloadSha256: sha('e'),
    afterV3: fingerprintV3(),
    ...overrides,
  };
  report.artifactSeal = { algorithm: 'sha256', payloadSha256: operatingBaselineContract.payloadHash(report) };
  return report;
}

function artifacts({ reportOverrides = {}, baselineOverrides = {} } = {}) {
  const report = sealedReport(reportOverrides);
  const reportFileSha256 = sha('f');
  const candidateReport = {
    candidateFingerprint: fingerprintV3(false),
    artifactSeal: { algorithm: 'sha256', payloadSha256: sha('e') },
  };
  const candidateArtifactFileSha256 = sha('d');
  const historicalBaselineV2 = {
    fingerprintVersion: 2,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: HISTORICAL_BASELINE_REFERENCE.totalMasterRows,
    globalMasterDataSha256: HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256,
    fileSha256: HISTORICAL_BASELINE_REFERENCE.fileSha256,
    tables: MASTER_DATA_TABLES.map((table, index) => ({
      table: table.table,
      rowCount: index === 0 ? 158 : 1,
      sha256: sha('1'),
      immutableCols: [...table.immutableCols],
      rowHashes: Array.from({ length: index === 0 ? 158 : 1 }, () => sha('2')),
    })),
  };
  const evidence = {
    candidateFileName: fingerprintTransition.CANDIDATE_FILE_NAME,
    candidateFileSha256: candidateArtifactFileSha256,
    candidatePayloadSha256: candidateReport.artifactSeal.payloadSha256,
    initializationReportFileName: operatingBaselineContract.INIT_REPORT_FILE_NAME,
    initializationReportFileSha256: reportFileSha256,
    initializationReportPayloadSha256: report.artifactSeal.payloadSha256,
    initializationTarget: report.target,
    candidateTargetVerification: {
      database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1',
      port: 5432,
      marker: 'traceflow-qa-industrial-disposable-v1',
      instanceId,
      identityAclHbaAndGuardsVerified: true,
      readOnlyTransaction: true,
    },
    transitionCandidateFingerprint: candidateReport.candidateFingerprint,
    initializationPlanSha256: report.planSha256,
    historicalBaselineV2,
    historicalAfterV2: report.afterV2,
    preservation: { allOriginalRowsPreserved: true, tableDeltas: [] },
    expectedDelta: report.expectedDelta,
    insertChangeSet: { counts: report.expectedDelta, permissionCodes: [] },
    afterV3: report.afterV3,
  };
  const baseline = operatingBaselineContract.sealOperatingBaseline({
    format: operatingBaselineContract.OPERATING_BASELINE_FORMAT,
    formatVersion: 1,
    sealedAt: '2026-12-14T08:01:00.000Z',
    target: {
      database: 'sistema_enterprise_qa_industrial_disposable',
      host: '127.0.0.1',
      port: 5432,
      marker: 'traceflow-qa-industrial-disposable-v1',
      migrator: 'traceflow_test_disposable_migrator',
      instanceId,
    },
    operatingFingerprint: fingerprintV3(),
    transitionEvidence: evidence,
    ...baselineOverrides,
  });
  return { report, reportFileSha256, candidateReport, candidateArtifactFileSha256, operationalBaseline: baseline, expectedInstanceId: instanceId };
}

test('global setup requires sealed committed initialization and operational v3 baseline linked to the same instance', () => {
  const input = artifacts();
  assert.equal(setup.assertOperationalEvidenceBindings(input), true);
});

test('global setup blocks missing guards, mismatched instance, and unlinked report/baseline seals', () => {
  const missingGuard = artifacts({ reportOverrides: { guardTriggersPreserved: 59 } });
  assert.throws(() => setup.assertOperationalEvidenceBindings(missingGuard), /60 guards/);

  const wrongInstance = artifacts({ baselineOverrides: { target: {
    database: 'sistema_enterprise_qa_industrial_disposable', host: '127.0.0.1', port: 5432,
    marker: 'traceflow-qa-industrial-disposable-v1', migrator: 'traceflow_test_disposable_migrator',
    instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  } } });
  assert.throws(() => setup.assertOperationalEvidenceBindings(wrongInstance), /instance|identity/i);

  const unlinked = artifacts();
  unlinked.operationalBaseline.transitionEvidence.initializationReportFileSha256 = sha('9');
  unlinked.operationalBaseline.artifactSeal.payloadSha256 = operatingBaselineContract.operatingBaselinePayloadHash(unlinked.operationalBaseline);
  assert.throws(() => setup.assertOperationalEvidenceBindings(unlinked), /bound to the exact committed report/);
});

test('global setup compares the live v3 fingerprint only to the sealed post-init operational baseline', () => {
  const { operationalBaseline } = artifacts();
  assert.equal(setup.assertLiveV3MatchesOperational(fingerprintV3(), operationalBaseline).matches, true);
  const changedLive = fingerprintV3();
  changedLive.tables[0].rowCount += 1;
  changedLive.totalMasterRows += 1;
  assert.throws(() => setup.assertLiveV3MatchesOperational(changedLive, operationalBaseline), /V3_OPERATIONAL_BASELINE_MISMATCH/);
  assert.equal(operationalBaseline.operatingFingerprint.totalMasterRows, 188);
});

test('baseline reader falls back to the prior operating seal only when no extension artifact exists', () => {
  const { operationalBaseline, expectedInstanceId } = artifacts();
  const source = setup.resolveBaselineSource({
    extensionArtifact: null,
    operationalBaseline,
    operationalBaselineFileSha256: sha('7'),
    expectedInstanceId,
  });
  assert.equal(source.kind, 'operational-baseline');
  assert.equal(source.fingerprint, operationalBaseline.operatingFingerprint);
  assert.equal(setup.assertLiveV3MatchesBaselineSource(fingerprintV3(), source).matches, true);
});

test('extension discovery falls back only when absent and propagates a present-seal validation failure', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-baseline-reader-'));
  const artifactPath = baselineExtension.getExtensionArtifactPath(directory);
  try {
    assert.equal(setup.extensionArtifactExists(directory), false);
    assert.equal(setup.readOptionalExtensionArtifact(directory), null);
    fs.writeFileSync(artifactPath, '{"status":"invalid"}\n', { flag: 'wx' });
    assert.equal(setup.extensionArtifactExists(directory), true);
    let reads = 0;
    assert.equal(setup.readOptionalExtensionArtifact(directory, {
      reader() { reads += 1; return { document: { status: 'SEALED' } }; },
    }).document.status, 'SEALED');
    assert.equal(reads, 1);
    assert.throws(() => setup.readOptionalExtensionArtifact(directory, {
      reader() { throw Object.assign(new Error('invalid extension seal'), { code: 'EXTENSION_SEAL_INVALID' }); },
    }), { code: 'EXTENSION_SEAL_INVALID' });
  } finally {
    if (fs.existsSync(artifactPath)) fs.unlinkSync(artifactPath);
    fs.rmdirSync(directory);
  }
});

test('extension discovery recognizes the separate v2 seal path and fails closed without its v1 parent', () => {
  const localDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-v2-baseline-reader-'));
  const directory = path.join(localDataDir, 'TraceFlow', 'qa-industrial');
  fs.mkdirSync(directory, { recursive: true });
  const v2ArtifactPath = path.join(directory, baselineExtensionV2.EXTENSION_FILE_NAME);
  try {
    assert.equal(setup.extensionArtifactExists(directory), false);
    assert.equal(setup.readOptionalExtensionArtifact(directory), null);
    fs.writeFileSync(v2ArtifactPath, '{}\n', { flag: 'wx' });
    assert.equal(setup.extensionArtifactExists(directory), true);
    assert.throws(() => setup.readOptionalExtensionArtifact(directory, { expectedInstanceId: '123e4567-e89b-42d3-a456-426614174000' }),
      { code: 'V2_PARENT_SEAL_MISSING' });
  } finally {
    if (fs.existsSync(v2ArtifactPath)) fs.unlinkSync(v2ArtifactPath);
    fs.rmdirSync(directory);
    fs.rmdirSync(path.dirname(directory));
    fs.rmdirSync(localDataDir);
  }
});

test('extension discovery recognizes v3 and refuses it when its verified v2 parent is absent', () => {
  const localDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-v3-baseline-reader-'));
  const directory = path.join(localDataDir, 'TraceFlow', 'qa-industrial');
  fs.mkdirSync(directory, { recursive: true });
  const v3ArtifactPath = path.join(directory, baselineExtensionV3.EXTENSION_FILE_NAME);
  try {
    assert.equal(setup.extensionArtifactExists(directory), false);
    fs.writeFileSync(v3ArtifactPath, '{}\n', { flag: 'wx' });
    assert.equal(setup.extensionArtifactExists(directory), true);
    assert.throws(() => setup.readOptionalExtensionArtifact(directory, { expectedInstanceId: instanceId }),
      { code: 'V3_PARENT_REQUIRED' });
  } finally {
    if (fs.existsSync(v3ArtifactPath)) fs.unlinkSync(v3ArtifactPath);
    fs.rmdirSync(directory);
    fs.rmdirSync(path.dirname(directory));
    fs.rmdirSync(localDataDir);
  }
});

test('baseline reader validates an extension chain against the preserved prior seal before selecting v3', () => {
  const { operationalBaseline, expectedInstanceId } = artifacts();
  const operationalBaselineFileSha256 = sha('7');
  const extensionDocument = {
    target: { instanceId: expectedInstanceId },
    priorOperatingSeal: { fileSha256: operationalBaselineFileSha256, document: operationalBaseline },
    finalOperatingFingerprint: fingerprintV3(),
  };
  let validationCalls = 0;
  const source = setup.resolveBaselineSource({
    extensionArtifact: { document: extensionDocument },
    operationalBaseline,
    operationalBaselineFileSha256,
    expectedInstanceId,
    validateExtensionSeal(document, options) {
      validationCalls += 1;
      assert.equal(document, extensionDocument);
      assert.deepEqual(options, { validatePriorSeal: true });
    },
  });
  assert.equal(validationCalls, 1);
  assert.equal(source.kind, 'extension');
  assert.equal(source.fingerprint, extensionDocument.finalOperatingFingerprint);
  const liveFingerprint = fingerprintV3();
  const liveResult = setup.assertLiveV3MatchesBaselineSource(liveFingerprint, source, {
    extensionMatcher(live, artifact) {
      assert.equal(live, liveFingerprint);
      assert.equal(artifact.document, extensionDocument);
      return 'extension-fingerprint-verified';
    },
  });
  assert.equal(liveResult, 'extension-fingerprint-verified');
});

test('baseline reader selects the verified v2 chain fingerprint through its exact embedded v1 operating seal', () => {
  const { operationalBaseline, expectedInstanceId } = artifacts();
  const operationalBaselineFileSha256 = sha('7');
  const v2Fingerprint = fingerprintV3();
  v2Fingerprint.globalMasterDataSha256 = sha('5');
  const chain = {
    chainVersion: 2,
    document: { target: { instanceId: expectedInstanceId }, finalOperatingFingerprint: v2Fingerprint },
    parent: { document: { priorOperatingSeal: { fileSha256: operationalBaselineFileSha256, document: operationalBaseline } } },
  };
  const source = setup.resolveBaselineSource({
    extensionArtifact: chain,
    operationalBaseline,
    operationalBaselineFileSha256,
    expectedInstanceId,
  });
  assert.equal(source.kind, 'extension');
  assert.equal(source.fingerprint, v2Fingerprint);
  assert.equal(setup.assertLiveV3MatchesBaselineSource(v2Fingerprint, source, {
    extensionMatcher(live, artifact) {
      assert.equal(live, v2Fingerprint);
      assert.equal(artifact, chain);
      return 'v2-chain-fingerprint-verified';
    },
  }), 'v2-chain-fingerprint-verified');
});

test('a present invalid extension or mismatched prior seal fails closed instead of falling back', () => {
  const { operationalBaseline, expectedInstanceId } = artifacts();
  const operationalBaselineFileSha256 = sha('7');
  assert.throws(() => setup.resolveBaselineSource({
    extensionArtifact: { document: {} },
    operationalBaseline,
    operationalBaselineFileSha256,
    expectedInstanceId,
  }), { code: 'EXTENSION_SEAL_INVALID' });

  const chainMismatch = {
    target: { instanceId: expectedInstanceId },
    priorOperatingSeal: { fileSha256: sha('8'), document: operationalBaseline },
    finalOperatingFingerprint: fingerprintV3(),
  };
  assert.throws(() => setup.resolveBaselineSource({
    extensionArtifact: chainMismatch,
    operationalBaseline,
    operationalBaselineFileSha256,
    expectedInstanceId,
    validateExtensionSeal: () => true,
  }), { code: 'EXTENSION_ORIGINAL_SEAL_BINDING_MISMATCH' });

  const invalidV2Parent = {
    chainVersion: 2,
    document: { target: { instanceId: expectedInstanceId }, finalOperatingFingerprint: fingerprintV3() },
    parent: { document: { priorOperatingSeal: { fileSha256: sha('8'), document: operationalBaseline } } },
  };
  assert.throws(() => setup.resolveBaselineSource({
    extensionArtifact: invalidV2Parent,
    operationalBaseline,
    operationalBaselineFileSha256,
    expectedInstanceId,
  }), { code: 'EXTENSION_ORIGINAL_SEAL_BINDING_MISMATCH' });
});
