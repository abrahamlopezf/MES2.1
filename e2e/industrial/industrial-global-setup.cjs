'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  assertTarget,
  openTargetConnection,
} = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const fingerprintTransition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const operatingBaselineContract = require('../../backend/src/scripts/qa-industrial-admin/seal-operating-baseline');
const baselineExtension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const baselineExtensionV3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const baselineExtensionV1 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v1.cjs');
const { isDeepStrictEqual } = require('node:util');

const HASH = (bytes) => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
const READ_ONLY_TRANSACTION_SQL = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function resolveIndustrialBaselineVersion(localDataDir, exists = fs.existsSync) {
  if (!localDataDir) throw new Error('Protected LOCALAPPDATA is required.');
  const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
  const v7 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
  const v6 = require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
  const v5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
  const v8File = path.join(localDataDir, 'TraceFlow', 'qa-industrial', v8.FILE);
  const v6File = path.join(localDataDir, 'TraceFlow', 'qa-industrial', v6.FILE);
  const v7File = path.join(localDataDir, 'TraceFlow', 'qa-industrial', v7.FILE);
  const v5File = path.join(localDataDir, 'TraceFlow', 'qa-industrial', v5.FILE);
  if (exists(`${v8File}.pending`) || exists(`${v7File}.pending`) || exists(`${v6File}.pending`)) throw new Error('A pending industrial baseline transition requires inspection.');
  if (exists(`${v5File}.pending`)) throw new Error('A pending industrial baseline transition requires inspection.');
  const { FILE } = require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs');
  const file = path.join(localDataDir, 'TraceFlow', 'qa-industrial', FILE);
  if (exists(`${file}.pending`)) throw new Error('A pending industrial baseline transition requires inspection.');
  if (exists(v7File)) {
    if (!exists(v8File) || !exists(v6File) || !exists(v5File) || !exists(file)) throw new Error('Industrial v7 seal requires its v8, v6, v5 and v4 parent seals.');
    return 7;
  }
  if (exists(v8File)) {
    if (!exists(v6File) || !exists(v5File) || !exists(file)) throw new Error('Industrial v8 seal requires its v6, v5 and v4 parent seals.');
    return 8;
  }
  if (exists(v6File)) {
    if (!exists(v5File) || !exists(file)) throw new Error('Industrial v6 seal requires its v5 and v4 parent seals.');
    return 6;
  }
  if (exists(v5File)) {
    if (!exists(file)) throw new Error('A v5 industrial baseline requires its sealed v4 parent.');
    return 5;
  }
  return exists(file) ? 4 : 3;
}

function readProtectedJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('Protected QA evidence must be a regular file.'), { code: 'PROTECTED_ARTIFACT_INVALID' });
  const bytes = fs.readFileSync(file);
  return { document: JSON.parse(bytes.toString('utf8')), fileSha256: HASH(bytes) };
}

function assertOperationalEvidenceBindings({ report, reportFileSha256, candidateReport, candidateArtifactFileSha256, operationalBaseline, expectedInstanceId }) {
  if (!operatingBaselineContract.verifyInitializationReportSeal(report)) {
    throw Object.assign(new Error('Initialization report seal is invalid.'), { code: 'INIT_REPORT_SEAL_MISMATCH' });
  }
  if (report?.formatVersion !== 1 || report.committed !== true || report.guardTriggersPreserved !== 60 ||
      !/^[a-f0-9]{64}$/i.test(String(reportFileSha256 || '')) ||
      !UUID_PATTERN.test(String(expectedInstanceId || ''))) {
    throw Object.assign(new Error('Committed initialization report, 60 guards, or protected artifact identity is invalid.'), { code: 'INIT_REPORT_CONTRACT_MISMATCH' });
  }
  const reportTarget = report.target;
  if (reportTarget?.database !== 'sistema_enterprise_qa_industrial_disposable' ||
      reportTarget?.host !== '127.0.0.1' || Number(reportTarget?.port) !== 5432 ||
      reportTarget?.migrator !== 'traceflow_test_disposable_migrator' || reportTarget?.instanceId !== expectedInstanceId) {
    throw Object.assign(new Error('Initialization report target/instance differs from the authorized QA identity.'), { code: 'INIT_REPORT_TARGET_MISMATCH' });
  }
  if (!/^[a-f0-9]{64}$/i.test(String(candidateArtifactFileSha256 || '')) ||
      report.transitionCandidateFileSha256 !== candidateArtifactFileSha256 ||
      report.transitionCandidatePayloadSha256 !== candidateReport?.artifactSeal?.payloadSha256) {
    throw Object.assign(new Error('Initialization report is not bound to the sealed v2→v3 candidate artifact.'), { code: 'INIT_REPORT_CANDIDATE_MISMATCH' });
  }

  const target = operationalBaseline.target;
  const evidence = operationalBaseline.transitionEvidence;
  if (operationalBaseline?.format !== operatingBaselineContract.OPERATING_BASELINE_FORMAT ||
      operationalBaseline?.formatVersion !== 1 || !operatingBaselineContract.verifyOperatingBaselineSeal(operationalBaseline) ||
      target?.database !== 'sistema_enterprise_qa_industrial_disposable' || target?.host !== '127.0.0.1' ||
      Number(target?.port) !== 5432 || target?.marker !== 'traceflow-qa-industrial-disposable-v1' ||
      target?.migrator !== 'traceflow_test_disposable_migrator' || target?.instanceId !== expectedInstanceId ||
      !UUID_PATTERN.test(String(target?.instanceId || ''))) {
    throw Object.assign(new Error('Sealed operating baseline target identity differs from the authorized industrial instance.'), { code: 'OPERATING_BASELINE_TARGET_MISMATCH' });
  }
  if (evidence?.initializationReportFileName !== operatingBaselineContract.INIT_REPORT_FILE_NAME ||
      evidence?.initializationReportFileSha256 !== reportFileSha256 ||
      evidence?.initializationReportPayloadSha256 !== report.artifactSeal.payloadSha256 ||
      !isDeepStrictEqual(evidence?.initializationTarget, reportTarget) ||
      evidence?.initializationPlanSha256 !== report.planSha256 ||
      evidence?.candidateFileName !== fingerprintTransition.CANDIDATE_FILE_NAME ||
      evidence?.candidateFileSha256 !== candidateArtifactFileSha256 ||
      evidence?.candidatePayloadSha256 !== candidateReport?.artifactSeal?.payloadSha256) {
    throw Object.assign(new Error('Sealed operating baseline is not bound to the exact committed report and transition artifact.'), { code: 'OPERATING_BASELINE_EVIDENCE_MISMATCH' });
  }
  if (report.guardTriggersPreserved !== 60 || evidence.preservation?.allOriginalRowsPreserved !== true ||
      evidence.historicalBaselineV2?.totalMasterRows !== 187 ||
      evidence.historicalBaselineV2?.globalMasterDataSha256 !== '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d' ||
      evidence.historicalBaselineV2?.fileSha256 !== '7dc2cdb1977036295ccfdf6895fa81fa920f42b8af40af040f8eeb3aa993c361' ||
      evidence.historicalAfterV2?.fingerprintVersion !== 2 ||
      evidence.historicalAfterV2?.totalMasterRows !== report.afterV2?.totalMasterRows ||
      !isDeepStrictEqual(evidence.expectedDelta, report.expectedDelta)) {
    throw Object.assign(new Error('Initialization report does not preserve the certified v2 history and exact insert-only transition evidence.'), { code: 'OPERATING_BASELINE_TRANSITION_MISMATCH' });
  }
  const reportV3 = fingerprintTransition.compareCandidateArtifact(report.afterV3, operationalBaseline.operatingFingerprint);
  const sealedTransitionV3 = fingerprintTransition.compareCandidateArtifact(evidence.afterV3, operationalBaseline.operatingFingerprint);
  if (!reportV3.matches || !sealedTransitionV3.matches) {
    throw Object.assign(new Error('Operating v3 baseline differs from the committed initialization v3 evidence.'), { code: 'OPERATING_BASELINE_TRANSITION_MISMATCH' });
  }
  const liveContract = operationalBaseline.operatingFingerprint;
  if (liveContract?.fingerprintVersion !== 3 || liveContract?.database !== target.database ||
      liveContract?.host !== target.host || Number(liveContract?.port) !== target.port ||
      liveContract?.tables?.length !== 30 || liveContract?.masterTablesEvaluated !== 30 ||
      liveContract?.totalMasterRows !== evidence.afterV3?.totalMasterRows ||
      liveContract?.globalMasterDataSha256 !== evidence.afterV3?.globalMasterDataSha256) {
    throw Object.assign(new Error('Operating fingerprint contract does not match the exact sealed post-init v3 target.'), { code: 'OPERATING_BASELINE_FINGERPRINT_MISMATCH' });
  }
  return true;
}

function assertLiveV3MatchesOperational(liveV3, operationalBaseline) {
  const comparison = fingerprintTransition.compareCandidateArtifact(liveV3, operationalBaseline?.operatingFingerprint);
  if (!comparison.matches) {
    throw Object.assign(new Error(`V3_OPERATIONAL_BASELINE_MISMATCH: ${comparison.differences.join('; ')}.`), { code: 'V3_OPERATIONAL_BASELINE_MISMATCH' });
  }
  return comparison;
}

function extensionArtifactExists(directory) {
  const files = [baselineExtensionV1.getExtensionArtifactPath(directory), path.join(directory, baselineExtension.EXTENSION_FILE_NAME),
    path.join(directory, baselineExtensionV3.EXTENSION_FILE_NAME)];
  let found = false;
  for (const file of files) {
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw Object.assign(new Error('Protected extension seal must be a regular, non-symlink file.'), { code: 'PROTECTED_ARTIFACT_INVALID' });
    }
    found = true;
  }
  return found;
}

function readOptionalExtensionArtifact(directory, {
  exists = extensionArtifactExists,
  reader,
  expectedInstanceId,
} = {}) {
  if (!exists(directory)) return null;
  if (reader) return reader(directory);
  const v3Path = path.join(directory, baselineExtensionV3.EXTENSION_FILE_NAME);
  if (fs.existsSync(v3Path)) return baselineExtensionV3.readAndVerifyExtensionChainV3({
    localDataDir: path.resolve(directory, '..', '..'),
    expectedInstanceId,
  });
  return baselineExtension.readAndVerifyExtensionChain({
    localDataDir: path.resolve(directory, '..', '..'),
    expectedInstanceId,
  });
}

function resolveBaselineSource({ extensionArtifact = null, operationalBaseline, operationalBaselineFileSha256, expectedInstanceId,
  validateExtensionSeal = baselineExtensionV1.assertExtensionSealContract }) {
  if (!extensionArtifact) {
    return {
      kind: 'operational-baseline',
      operationalBaseline,
      fingerprint: operationalBaseline?.operatingFingerprint,
    };
  }

  const document = extensionArtifact.document || extensionArtifact;
  if (!extensionArtifact.chainVersion) validateExtensionSeal(document, { validatePriorSeal: true });
  const prior = document.priorOperatingSeal || extensionArtifact.parent?.document?.priorOperatingSeal;
  if (prior?.fileSha256 !== operationalBaselineFileSha256 ||
      !isDeepStrictEqual(prior?.document, operationalBaseline) ||
      document.target?.instanceId !== expectedInstanceId) {
    throw Object.assign(new Error('Extension does not preserve the exact original operating seal and authorized instance.'), {
      code: 'EXTENSION_ORIGINAL_SEAL_BINDING_MISMATCH',
    });
  }
  return { kind: 'extension', extensionArtifact, document, fingerprint: document.finalOperatingFingerprint };
}

function assertLiveV3MatchesBaselineSource(liveV3, source, { extensionMatcher } = {}) {
  if (source?.kind === 'extension') {
    extensionMatcher ||= source.extensionArtifact?.chainVersion === 3
      ? baselineExtensionV3.assertLiveFingerprintMatchesExtensionV3
      : baselineExtension.assertLiveFingerprintMatchesExtension;
    return extensionMatcher(liveV3, source.extensionArtifact);
  }
  if (source?.kind === 'operational-baseline') {
    return assertLiveV3MatchesOperational(liveV3, source.operationalBaseline);
  }
  throw Object.assign(new Error('No verified operational baseline source is selected.'), { code: 'BASELINE_SOURCE_INVALID' });
}

function safeMessage(error, protectedEnv) {
  let message = String(error?.message || 'preflight check failed');
  for (const key of ['DB_TEST_PASSWORD', 'TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD']) {
    const secret = protectedEnv?.[key];
    if (secret) message = message.split(secret).join('[redacted]');
  }
  return message;
}

async function industrialGlobalSetup() {
  let protectedEnv;
  let client;
  let transactionOpen = false;
  try {
    protectedEnv = readIndustrialQaEnv();
    const version = resolveIndustrialBaselineVersion(process.env.LOCALAPPDATA);
    if (version === 7) {
      await require('./industrial-global-setup.v7.cjs')();
      return;
    }
    if (version === 8) {
      await require('./industrial-global-setup.v8.cjs')();
      return;
    }
    if (version === 6) {
      await require('./industrial-global-setup.v6.cjs')();
      return;
    }
    if (version === 5) {
      await require('./industrial-global-setup.v5.cjs').industrialGlobalSetupV5();
      return;
    }
    if (version === 4) {
      await require('./industrial-global-setup.v4.cjs').industrialGlobalSetupV4();
      return;
    }
    const { baseline, fileSha256: baselineFileSha256 } = fingerprintTransition.loadPinnedBaseline();
    const candidateBytes = fs.readFileSync(fingerprintTransition.candidateArtifactPath());
    const candidateArtifact = JSON.parse(candidateBytes.toString('utf8'));
    const candidateArtifactFileSha256 = HASH(candidateBytes);
    const initialization = readProtectedJson(operatingBaselineContract.getInitReportPath());
    const operationalPath = operatingBaselineContract.getOperatingBaselinePath();
    const operational = readProtectedJson(operationalPath);
    assertOperationalEvidenceBindings({
      report: initialization.document,
      reportFileSha256: initialization.fileSha256,
      candidateReport: candidateArtifact,
      candidateArtifactFileSha256,
      operationalBaseline: operational.document,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    });
    operatingBaselineContract.assertOperatingBaselineContract(operational.document);
    operatingBaselineContract.assertInitializationReport({
      report: initialization.document,
      reportFileSha256: initialization.fileSha256,
      baseline,
      baselineFileSha256,
      candidateReport: candidateArtifact,
      candidateArtifactFileSha256,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    });
    const protectedDirectory = path.dirname(operationalPath);
    const extensionArtifact = readOptionalExtensionArtifact(protectedDirectory, { expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID });
    const baselineSource = resolveBaselineSource({
      extensionArtifact,
      operationalBaseline: operational.document,
      operationalBaselineFileSha256: operational.fileSha256,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    });

    client = await openTargetConnection(protectedEnv);
    await client.query(READ_ONLY_TRANSACTION_SQL);
    transactionOpen = true;
    await assertTarget(client, protectedEnv);
    const liveV3 = await fingerprintTransition.fingerprintCandidateV3(client);
    assertLiveV3MatchesBaselineSource(liveV3, baselineSource);
    await client.query('ROLLBACK');
    transactionOpen = false;
  } catch (error) {
    const code = error?.code || 'PREFLIGHT_FAILED';
    throw new Error(`Industrial QA preflight failed closed (${code}): ${safeMessage(error, protectedEnv)}`);
  } finally {
    if (transactionOpen && client?._connected) await client.query('ROLLBACK').catch(() => {});
    if (client?._connected) await client.end().catch(() => {});
  }
}

module.exports = {
  industrialGlobalSetup,
  resolveIndustrialBaselineVersion,
  readProtectedJson,
  assertOperationalEvidenceBindings,
  assertLiveV3MatchesOperational,
  extensionArtifactExists,
  readOptionalExtensionArtifact,
  resolveBaselineSource,
  assertLiveV3MatchesBaselineSource,
};
