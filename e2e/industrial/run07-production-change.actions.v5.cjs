'use strict';

const crypto = require('node:crypto');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const BINDING_FORMAT = 'traceflow-industrial-run07-changeover-binding';
const BINDING_VERSION = 2;
const RUN_ID = 'RUN-07';
const ACTION_ROUTE = 'POST /queue/switch';
const ACTION_API_PATH = '/api/extrusion/queue/switch';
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

function assertBinding(binding, expectedInstanceId, extensionChain) {
  const chain = extensionChain;
  const document = chain?.document;
  const evidence = document?.extensionEvidence;
  const catalog = evidence?.fixtureCatalog;
  const run07Scope = evidence?.catalogScope?.run07;
  const run06Scope = evidence?.catalogScope?.run06;
  if (chain?.chainVersion !== 2 || chain?.version !== 2 || document?.status !== 'SEALED' ||
      evidence?.guards?.before !== 60 || evidence?.guards?.after !== 60 || !catalog) {
    fail('RUN07_V2_CHAIN_INVALID', 'RUN-07 requires the verified write-once v2 chain with 60 guards and its sealed TEST_ONLY catalog.');
  }
  if (binding?.format !== BINDING_FORMAT || binding.formatVersion !== BINDING_VERSION || binding.runId !== RUN_ID ||
      binding.status !== 'SEALED' || binding.testOnly !== true || binding.fixtureClass !== 'TEST_ONLY' ||
      binding.marker !== 'TEST_ONLY' || binding.artifactSeal?.algorithm !== 'sha256' ||
      binding.artifactSeal.payloadSha256 !== payloadSha256(binding)) {
    fail('RUN07_BINDING_SEAL_INVALID', 'RUN-07 requires a sealed v2 TEST_ONLY binding artifact.');
  }
  const expectedTarget = { ...TARGET_IDENTITY, instanceId: expectedInstanceId };
  if (!UUID_PATTERN.test(String(expectedInstanceId || '')) || !binding.target ||
      Object.entries(expectedTarget).some(([key, value]) => binding.target[key] !== value) ||
      document.target?.instanceId !== expectedInstanceId) {
    fail('RUN07_BINDING_TARGET_MISMATCH', 'RUN-07 binding and v2 extension chain must target the exact protected industrial QA instance.');
  }
  const namespace = String(document.fixtureNamespace || '');
  const executionKey = String(catalog.executionKey || '').toUpperCase();
  if (!UUID_PATTERN.test(executionKey) || catalog.namespace !== namespace ||
      binding.executionKey !== executionKey || binding.namespace !== namespace || binding.fixtureNamespace !== namespace ||
      binding.fixtureId !== namespace || binding.chainFileSha256 !== chain.fileSha256) {
    fail('RUN07_BINDING_NAMESPACE_INVALID', 'RUN-07 must use the exact v2 fixture namespace and protected extension artifact hash.');
  }
  const baseline = binding.baseline;
  const historical = evidence.priorHistoricalBaseline;
  const operationalFingerprint = document.finalOperatingFingerprint?.globalMasterDataSha256;
  if (historical?.totalMasterRows !== 187 || historical?.globalMasterDataSha256 !== HISTORICAL_BASELINE_SHA256 ||
      baseline?.historicalRowCount !== historical.totalMasterRows || baseline?.historicalSha256 !== historical.globalMasterDataSha256 ||
      baseline?.operationalSealStatus !== 'SEALED' || baseline?.operationalSealFileSha256 !== document.priorOperatingSeal?.fileSha256 ||
      baseline?.fingerprintV3 !== operationalFingerprint || !SHA256_PATTERN.test(String(operationalFingerprint || '')) ||
      document.finalOperatingFingerprint?.fingerprintVersion !== 3) {
    fail('RUN07_BINDING_BASELINE_INVALID', 'RUN-07 must reference the preserved historical baseline and the exact sealed v2 operational v3 fingerprint.');
  }
  if (run07Scope?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' ||
      Number(binding.references?.extruderId) !== Number(run07Scope.extruderId) ||
      Number(binding.references?.initialFormula?.id) !== Number(run07Scope.sourceFormulaId) ||
      Number(binding.references?.targetFormula?.id) !== Number(run07Scope.targetFormulaId) ||
      [binding.references?.initialFormula, binding.references?.targetFormula].some((formula) => formula?.testOnly !== true ||
        formula?.active !== true || formula?.compatibleWithExtruder !== true || formula?.fixtureNamespace !== document.fixtureNamespace) ||
      Number(binding.references?.initialFormula?.ptiProductId) !== Number(run07Scope.sourcePtiProductId) ||
      Number(binding.references?.targetFormula?.ptiProductId) !== Number(run07Scope.targetPtiProductId) ||
      Number(binding.references?.extruderId) !== Number(evidence.catalogScope?.references?.extruderId) ||
      run06Scope?.status !== 'FIXTURE_ONLY_NOT_EXECUTED') {
    fail('RUN07_BINDING_FIXTURE_INVALID', 'RUN-07 formula/PTI/machine references differ from the protected v2 catalog scope.');
  }
  const refs = binding.references;
  const activeQueue = refs?.activeQueue;
  const waitingQueue = refs?.waitingQueue;
  const positiveId = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
  const queueFixtureBound = (queue) => Number.isSafeInteger(Number(queue?.qrCodeId)) && Number(queue.qrCodeId) > 0 &&
    Number.isSafeInteger(Number(queue?.qrBatchId)) && Number(queue.qrBatchId) > 0 &&
    typeof queue?.qrBatchCode === 'string' && queue.qrBatchCode.length > 0 &&
    String(queue?.qrBatchNotes || '').includes('TEST_ONLY') && String(queue.qrBatchNotes).includes(namespace) &&
    typeof queue?.qr === 'string' && queue.qr.length > 0;
  if (!positiveId(refs?.shiftSessionId) || !positiveId(refs?.extruderId) || !activeQueue || !waitingQueue ||
      !positiveId(activeQueue.id) || !positiveId(waitingQueue.id) || Number(activeQueue.id) === Number(waitingQueue.id) ||
      activeQueue.status !== 'ACTIVA' || waitingQueue.status !== 'EN_ESPERA' ||
      Number(activeQueue.formulaId) !== Number(run07Scope.sourceFormulaId) ||
      Number(waitingQueue.formulaId) !== Number(run07Scope.targetFormulaId) ||
      [activeQueue, waitingQueue].some((queue) => queue.testOnly !== true || queue.fixtureNamespace !== namespace || !queueFixtureBound(queue))) {
    fail('RUN07_BINDING_QUEUES_INVALID', 'RUN-07 binding must identify the exact active/waiting queue QR and its TEST_ONLY namespace-bound QR batch readback.');
  }
  const contract = catalog.run07?.syntheticMeasurementContract;
  const changeover = binding.changeover;
  const measurements = changeover?.measurements;
  const mass = changeover?.massBalance;
  if (!contract || changeover?.sourceSnapshotVerified !== true ||
      measurements?.provenance !== contract.provenance || measurements?.scaleReference !== contract.scaleReference ||
      String(measurements?.measuredAt) !== String(contract.measuredAt) ||
      Number(measurements?.purgeWeightKg) !== Number(contract.purgeWeightKg) ||
      Number(measurements?.purgePercentage) !== Number(contract.purgePercentage) ||
      Number(measurements?.purgePercentageDenominatorKg) !== Number(contract.purgePercentageDenominatorKg) ||
      Number(measurements?.remnantWeightKg) !== Number(contract.remnantWeightKg) ||
      Number(measurements?.activeRemainderKg) !== Number(contract.activeRemainderKg) ||
      measurements?.remainingMixDisposition !== contract.remainingMixDisposition ||
      changeover.massBalance?.reconciled !== true ||
      Number(mass.inputKg) !== Number(contract.initialQueueMassBalance.inputKg) ||
      Number(mass.goodOutputKg) !== Number(contract.initialQueueMassBalance.goodOutputKg) ||
      Number(mass.productionScrapKg) !== Number(contract.initialQueueMassBalance.productionScrapKg) ||
      Number(mass.remainingKg) !== Number(contract.initialQueueMassBalance.remainingKg) ||
      Math.abs(Number(mass.inputKg) - Number(mass.goodOutputKg) - Number(mass.productionScrapKg) - Number(mass.remainingKg)) > 0.001) {
    fail('RUN07_BINDING_MEASUREMENT_INVALID', 'RUN-07 measured inputs and source mass balance must match the explicit v2 TEST_ONLY contract.');
  }
  return binding;
}

function inspectAllowedActionContract(snapshot) {
  if (!Array.isArray(snapshot?.allowed_actions)) {
    return { valid: false, code: 'RUN07_ALLOWED_ACTIONS_MISSING', reason: `RUN-07 bloqueada antes del POST: backend no publica allowed_actions para ${ACTION_ROUTE}.` };
  }
  const contract = snapshot.actionContract;
  if (!contract || contract.verified !== true || contract.route !== ACTION_ROUTE ||
      typeof contract.allowedAction !== 'string' || !snapshot.allowed_actions.includes(contract.allowedAction)) {
    return { valid: false, code: 'RUN07_ACTION_CONTRACT_MISMATCH', reason: `RUN-07 bloqueada: allowed_actions no verifica ${ACTION_ROUTE}.` };
  }
  return { valid: true, code: null, reason: null, allowedAction: contract.allowedAction };
}

function assertActionRequest(requestBody, binding) {
  const measurements = binding.changeover.measurements;
  if (Number(requestBody?.queue_id) !== Number(binding.references.waitingQueue.id) ||
      Number(requestBody?.purge_weight_kg) !== Number(measurements.purgeWeightKg) ||
      Number(requestBody?.purge_percentage) !== Number(measurements.purgePercentage) ||
      Number(requestBody?.remnant_weight_kg) !== Number(measurements.remnantWeightKg) ||
      requestBody?.remaining_mix_disposition !== measurements.remainingMixDisposition ||
      !Array.isArray(requestBody?.scrap_items) || requestBody.scrap_items.length !== 0 ||
      !String(requestBody?.notes || '').includes(binding.namespace)) {
    fail('RUN07_ACTION_REQUEST_MISMATCH', 'Visible RUN-07 POST differs from its sealed TEST_ONLY queue, measurement, or namespace contract.');
  }
  return true;
}

function assertPreActionBalances({ source, target }, binding) {
  const sourceContract = binding.changeover.massBalance;
  const targetKg = Number(binding.changeover.measurements.purgePercentageDenominatorKg);
  if (Number(source?.batch_size_kg) !== Number(sourceContract.inputKg) ||
      Number(source?.good_output_kg) !== Number(sourceContract.goodOutputKg) ||
      Number(source?.total_scrap_kg) !== Number(sourceContract.productionScrapKg) ||
      Number(source?.remaining_mixture_kg) !== Number(sourceContract.remainingKg) ||
      Number(target?.batch_size_kg) !== targetKg || Number(target?.good_output_kg) !== 0 ||
      Number(target?.total_scrap_kg) !== 0 || Number(target?.remaining_mixture_kg) !== targetKg ||
      Number(target?.scrap_records_count) !== 0) {
    fail('RUN07_PRE_ACTION_BALANCE_INVALID', 'RUN-07 source and target mass-balance readbacks differ from the sealed TEST_ONLY pre-action snapshot.');
  }
  return true;
}

function assertPersistedReadback({ queues, transition, scrapLogs, sourceMassBalance, targetMassBalance }, binding) {
  const active = binding.references.activeQueue;
  const waiting = binding.references.waitingQueue;
  const logs = Array.isArray(scrapLogs) ? scrapLogs : [];
  const transitionId = Number(transition?.id);
  const matchingLogs = logs.filter((log) => Number(log.transition_id) === transitionId);
  const estimated = matchingLogs.filter((log) => log.category === 'MEZCLA_NUEVA' && log.reason === 'PURGA_TRANSICION_ESTIMADA');
  const sourceReadback = queues.find((queue) => Number(queue.id) === Number(active.id));
  const targetReadback = queues.find((queue) => Number(queue.id) === Number(waiting.id));
  if (!Number.isSafeInteger(transitionId) || transitionId <= 0 || Number(transition.purge_weight_kg) !== Number(binding.changeover.measurements.purgeWeightKg) ||
      Number(transition.remnant_weight_kg) !== Number(binding.changeover.measurements.remnantWeightKg) ||
      Number(transition.from_queue_id) !== Number(active.id) || Number(transition.to_queue_id) !== Number(waiting.id) ||
      !sourceReadback || sourceReadback.status !== 'CANCELADA' ||
      Number(sourceReadback.container_remaining_quantity_kg) !== Number(binding.changeover.measurements.remnantWeightKg) ||
      !targetReadback || targetReadback.status !== 'ACTIVA' || Number(targetReadback.formula_id) !== Number(waiting.formulaId) ||
      matchingLogs.length !== 1 || estimated.length !== 1 || Number(estimated[0].estimated_weight_kg) !== 12.5 ||
      estimated[0].actual_weight_kg !== null || estimated[0].transition?.from_mixture_qr !== active.qr ||
      estimated[0].transition?.to_mixture_qr !== waiting.qr ||
      !String(estimated[0].transition?.notes || '').includes('Purgante pesado: 1.250 kg.') ||
      !String(estimated[0].transition?.notes || '').includes('Remanente pesado: 60.000 kg') ||
      Number(sourceMassBalance?.good_output_kg) !== Number(binding.changeover.massBalance.goodOutputKg) ||
      Number(sourceMassBalance?.total_scrap_kg) !== Number(binding.changeover.massBalance.productionScrapKg) ||
      Number(sourceMassBalance?.remaining_mixture_kg) !== Number(binding.changeover.massBalance.remainingKg) ||
      Number(targetMassBalance?.estimated_scrap_kg) !== 12.5 || Number(targetMassBalance?.good_output_kg) !== 0 ||
      Number(targetMassBalance?.remaining_mixture_kg) !== 237.5 || Number(targetMassBalance?.scrap_records_count) !== 1) {
    fail('RUN07_PERSISTED_READBACK_INVALID', 'RUN-07 post-commit queue, transition, estimated scrap, or mass-balance readback does not reconcile.');
  }
  return true;
}

module.exports = {
  BINDING_FORMAT,
  BINDING_VERSION,
  RUN_ID,
  ACTION_ROUTE,
  ACTION_API_PATH,
  HISTORICAL_BASELINE_SHA256,
  canonicalJson,
  payloadSha256,
  sealBinding,
  assertBinding,
  inspectAllowedActionContract,
  assertActionRequest,
  assertPreActionBalances,
  assertPersistedReadback,
};
