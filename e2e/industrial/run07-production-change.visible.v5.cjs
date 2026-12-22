'use strict';

const crypto = require('node:crypto');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const actionContract = require('./run07-production-change.actions.v5.cjs');

const BINDING_FORMAT = 'traceflow-industrial-run07-changeover-binding';
const BINDING_VERSION = 5;
const RUN_ID = 'RUN-07';
const HISTORICAL_BASELINE_SHA256 = '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d';
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadSha256(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function sealBinding(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return { ...payload, artifactSeal: { algorithm: 'sha256', payloadSha256: payloadSha256(payload) } };
}

function scenarioFor(chain) {
  return require('./run07-measurement-contract.v5.cjs').resolveScenarioV5(chain);
}

function historicalBaseline(document) {
  return document?.extensionEvidence?.priorHistoricalBaseline ||
    document?.parentSeal?.document?.extensionEvidence?.priorHistoricalBaseline;
}

function operationalSealReference(seal,chain,expectedInstanceId) {
  const v3=require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
  const v5=require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
  const doc=seal?.document, fp=doc?.after?.operationalV3;
  if (doc?.format!=='traceflow-industrial-run01-catalog-extension' || doc.version!==5 || doc.status!=='SEALED' ||
      !v3.verifyExtensionSeal(doc) || doc.target?.instanceId!==expectedInstanceId || seal?.parent?.parent?.fileSha256!==chain?.fileSha256 ||
      doc.guards?.before!==60 || doc.guards?.after!==60 || !SHA256_PATTERN.test(String(seal?.fileSha256||'')) ||
      fp?.fingerprintVersion!==3 || !SHA256_PATTERN.test(String(fp?.globalMasterDataSha256||'')) ||
      !Number.isSafeInteger(Number(fp?.totalMasterRows)) || Number(fp.totalMasterRows)<=187)
    fail('RUN07_OPERATING_SEAL_INVALID','RUN-07 requires the verified current v5 operating seal linked to its v3 scenario.');
  return {version:5,fileName:v5.FILE,fileSha256:seal.fileSha256,fingerprintVersion:3,
    totalMasterRows:Number(fp.totalMasterRows),globalMasterDataSha256:fp.globalMasterDataSha256};
}

function assertBinding(binding, expectedInstanceId, chain, operatingSeal) {
  const document = chain?.document;
  const evidence = document?.extensionEvidence;
  const scenario = scenarioFor(chain);
  if (chain?.chainVersion !== 3 || chain?.version !== 3 || document?.status !== 'SEALED' ||
      evidence?.guards?.before !== 60 || evidence?.guards?.after !== 60 || !scenario) {
    fail('RUN07_V3_CHAIN_INVALID', 'RUN-07 requires the verified sealed v3 operational extension with all 60 guards and its RUN-07 fixture references.');
  }
  if (binding?.format !== BINDING_FORMAT || binding.formatVersion !== BINDING_VERSION || binding.runId !== RUN_ID ||
      binding.status !== 'SEALED' || binding.testOnly !== true || binding.fixtureClass !== 'TEST_ONLY' ||
      binding.marker !== 'TEST_ONLY' || binding.artifactSeal?.algorithm !== 'sha256' ||
      binding.artifactSeal.payloadSha256 !== payloadSha256(binding)) {
    fail('RUN07_BINDING_SEAL_INVALID', 'RUN-07 requires a sealed v3 TEST_ONLY binding artifact.');
  }
  if (!UUID_PATTERN.test(String(expectedInstanceId || '')) || document.target?.instanceId !== expectedInstanceId ||
      !binding.target || Object.entries({ ...TARGET_IDENTITY, instanceId: expectedInstanceId }).some(([key, value]) => binding.target[key] !== value)) {
    fail('RUN07_BINDING_TARGET_MISMATCH', 'RUN-07 binding and v3 extension must target the exact protected industrial QA instance.');
  }
  const namespace = String(scenario.fixtureNamespace || '');
  if (scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !namespace || binding.namespace !== namespace ||
      binding.fixtureNamespace !== namespace || binding.fixtureId !== namespace || binding.chainFileSha256 !== chain.fileSha256 ||
      !UUID_PATTERN.test(String(binding.executionKey || '')) ||
      String(binding.executionKey).toUpperCase() !== String(evidence.executionKey || document.executionKey || binding.executionKey).toUpperCase()) {
    fail('RUN07_BINDING_NAMESPACE_INVALID', 'RUN-07 must use the exact v3 TEST_ONLY namespace, execution key and protected artifact hash.');
  }
  const historical = historicalBaseline(document);
  const operationalFingerprint = document.finalOperatingFingerprint?.globalMasterDataSha256;
  if (Number(historical?.totalMasterRows) !== 187 || historical?.globalMasterDataSha256 !== HISTORICAL_BASELINE_SHA256 ||
      binding.baseline?.historicalRowCount !== 187 || binding.baseline?.historicalSha256 !== HISTORICAL_BASELINE_SHA256 ||
      binding.baseline?.operationalSealStatus !== 'SEALED' ||
      binding.baseline?.operationalSealFileSha256 !== document.priorOperatingSeal?.fileSha256 ||
      binding.baseline?.fingerprintV3 !== operationalFingerprint || !SHA256_PATTERN.test(String(operationalFingerprint || '')) ||
      Number(document.finalOperatingFingerprint?.fingerprintVersion) !== 3) {
    fail('RUN07_BINDING_BASELINE_INVALID', 'RUN-07 must preserve the historical baseline and reference the exact sealed operational fingerprint v3.');
  }
  if (canonicalJson(binding.baseline?.operationalSealV5)!==canonicalJson(operationalSealReference(operatingSeal,chain,expectedInstanceId)))
    fail('RUN07_BINDING_OPERATING_SEAL_MISMATCH','RUN-07 current v5 operational seal reference differs.');
  if (binding.measurementContractSha256 !== require('./run07-measurement-contract.v5.cjs').measurementContractSha256(chain)) fail('RUN07_MEASUREMENT_SEAL_MISMATCH', 'V5 measurement contract hash differs.');
  const source = scenario.source;
  const target = scenario.target;
  const refs = scenario.references;
  if (!source || !target || !refs || Number(scenario.extruderId) !== 2 || scenario.extruderCode !== 'EXT-02' ||
      Number(source.formulaId) !== Number(refs.sourceFormulaId) || Number(target.formulaId) !== Number(refs.targetFormulaId) ||
      Number(source.ptiProductId) !== Number(refs.sourcePtiProductId) || Number(target.ptiProductId) !== Number(refs.targetPtiProductId) ||
      source.color !== 'AZUL' || target.color !== 'VERDE' || Number(source.batchSizeKg) !== 250 || Number(target.batchSizeKg) !== 250 ||
      Number(source.containerCount) !== 1 || Number(target.containerCount) !== 1 || !Array.isArray(refs.materialIds) || refs.materialIds.length !== 6 ||
      new Set(refs.materialIds.map(Number)).size !== 6 || refs.materialIds.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0) ||
      scenario.syntheticMeasurementContract?.provenance !== 'TEST_ONLY_SYNTHETIC') {
    fail('RUN07_V3_FIXTURE_INVALID', 'RUN-07 source/target formulas, PTIs, colors, sizes, materials, or synthetic measurement contract differ from the v3 seal.');
  }
  const formulaRefs = [binding.references?.initialFormula, binding.references?.targetFormula];
  if (Number(binding.references?.extruderId) !== Number(scenario.extruderId) ||
      Number(formulaRefs[0]?.id) !== Number(source.formulaId) || Number(formulaRefs[1]?.id) !== Number(target.formulaId) ||
      Number(formulaRefs[0]?.ptiProductId) !== Number(source.ptiProductId) || Number(formulaRefs[1]?.ptiProductId) !== Number(target.ptiProductId) ||
      formulaRefs[0]?.code !== source.formulaCode || formulaRefs[1]?.code !== target.formulaCode ||
      formulaRefs[0]?.ptiCode !== source.ptiCode || formulaRefs[1]?.ptiCode !== target.ptiCode ||
      formulaRefs[0]?.color !== source.color || formulaRefs[1]?.color !== target.color ||
      formulaRefs.some((formula) => formula?.testOnly !== true || formula?.active !== true ||
        formula?.compatibleWithExtruder !== true || formula?.fixtureNamespace !== namespace || Number(formula?.batchSizeKg) !== 250)) {
    fail('RUN07_BINDING_FIXTURE_INVALID', 'RUN-07 formula/PTI/machine references differ from the protected v3 fixture contract.');
  }
  if (canonicalJson(binding.fixtureReferences?.materialIds?.map(Number)) !== canonicalJson(refs.materialIds.map(Number))) {
    fail('RUN07_BINDING_MATERIALS_INVALID', 'RUN-07 binding material IDs differ from the sealed v3 TEST_ONLY fixture references.');
  }
  const positiveId = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
  const active = binding.references?.activeQueue;
  const waiting = binding.references?.waitingQueue;
  const queueFixtureBound = (queue) => Number.isSafeInteger(Number(queue?.qrCodeId)) && Number(queue.qrCodeId) > 0 &&
    Number.isSafeInteger(Number(queue?.qrBatchId)) && Number(queue.qrBatchId) > 0 &&
    typeof queue?.qrBatchCode === 'string' && queue.qrBatchCode.length > 0 &&
    String(queue?.qrBatchNotes || '').includes('TEST_ONLY') && String(queue.qrBatchNotes).includes(namespace) &&
    typeof queue?.qr === 'string' && queue.qr.length > 0;
  if (!positiveId(binding.references?.shiftSessionId) || !positiveId(binding.references?.supervisorUserId) ||
      !positiveId(binding.references?.extruderId) || !active || !waiting ||
      !positiveId(active.id) || !positiveId(waiting.id) || Number(active.id) === Number(waiting.id) ||
      active.status !== 'ACTIVA' || waiting.status !== 'EN_ESPERA' ||
      Number(active.formulaId) !== Number(source.formulaId) || Number(waiting.formulaId) !== Number(target.formulaId) ||
      [active, waiting].some((queue) => queue.testOnly !== true || queue.fixtureNamespace !== namespace || !queueFixtureBound(queue))) {
    fail('RUN07_BINDING_QUEUES_INVALID', 'RUN-07 binding must identify the exact persisted active/waiting queues and TEST_ONLY QR batches.');
  }
  const contract = scenario.syntheticMeasurementContract;
  const measurements = binding.changeover?.measurements;
  const mass = binding.changeover?.massBalance;
  const sourceProduction = contract?.sourceProduction;
  const boundSourceProduction = binding.changeover?.sourceProduction;
  if (binding.changeover?.sourceSnapshotVerified !== true || !contract ||
      Number(contract.purgeWeightKg) !== 1.25 || Number(contract.purgePercentage) !== 5 ||
      Number(contract.purgePercentageDenominatorKg) !== 250 || Number(contract.estimatedIncomingMixTransitionScrapKg) !== 12.5 ||
      Number(contract.remnantWeightKg) !== 60 || Number(contract.activeRemainderKg) !== 60 ||
      contract.remainingMixDisposition !== 'WIP' ||
      canonicalJson(contract.initialQueueMassBalance) !== canonicalJson({ inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60 }) ||
      sourceProduction?.physicalEvidence !== false || sourceProduction?.provenance !== 'TEST_ONLY_SYNTHETIC' ||
      Number(sourceProduction?.ptiUnitWeightKg) !== 0.9 || Number(sourceProduction?.pieces) !== 200 ||
      Number(sourceProduction?.netWeightKg) !== 180 || Number(sourceProduction?.estimatedScrapWeightKg) !== 10 ||
      sourceProduction?.scrapReason !== 'DESPERDICIO_OPERATIVO' || Number(sourceProduction?.rackCapacityPieces) !== 100 ||
      Number(sourceProduction?.rackCount) !== 2 ||
      canonicalJson(boundSourceProduction) !== canonicalJson(sourceProduction) ||
      measurements?.provenance !== contract.provenance || measurements?.scaleReference !== contract.scaleReference ||
      String(measurements?.measuredAt) !== String(contract.measuredAt) ||
      Number(measurements?.purgeWeightKg) !== Number(contract.purgeWeightKg) ||
      Number(measurements?.purgePercentage) !== Number(contract.purgePercentage) ||
      Number(measurements?.purgePercentageDenominatorKg) !== Number(contract.purgePercentageDenominatorKg) ||
      Number(measurements?.remnantWeightKg) !== Number(contract.remnantWeightKg) ||
      Number(measurements?.activeRemainderKg) !== Number(contract.activeRemainderKg) ||
      measurements?.remainingMixDisposition !== contract.remainingMixDisposition ||
      binding.changeover?.massBalance?.reconciled !== true ||
      Number(mass?.inputKg) !== Number(contract.initialQueueMassBalance.inputKg) ||
      Number(mass?.goodOutputKg) !== Number(contract.initialQueueMassBalance.goodOutputKg) ||
      Number(mass?.productionScrapKg) !== Number(contract.initialQueueMassBalance.productionScrapKg) ||
      Number(mass?.remainingKg) !== Number(contract.initialQueueMassBalance.remainingKg) ||
      Math.abs(Number(mass?.inputKg) - Number(mass?.goodOutputKg) - Number(mass?.productionScrapKg) - Number(mass?.remainingKg)) > 0.001) {
    fail('RUN07_BINDING_MEASUREMENT_INVALID', 'RUN-07 measurements and source mass balance must match the sealed v3 TEST_ONLY contract.');
  }
  return binding;
}

module.exports = {
  BINDING_FORMAT, BINDING_VERSION, RUN_ID, HISTORICAL_BASELINE_SHA256,
  canonicalJson, payloadSha256, sealBinding, scenarioFor, historicalBaseline, operationalSealReference, assertBinding,
  inspectAllowedActionContract: actionContract.inspectAllowedActionContract,
  assertActionRequest: actionContract.assertActionRequest,
  assertPreActionBalances: actionContract.assertPreActionBalances,
  assertPersistedReadback: actionContract.assertPersistedReadback,
  ACTION_ROUTE: actionContract.ACTION_ROUTE,
  ACTION_API_PATH: actionContract.ACTION_API_PATH,
};
