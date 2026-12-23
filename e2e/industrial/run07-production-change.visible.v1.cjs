'use strict';

const crypto = require('node:crypto');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const BINDING_FORMAT = 'traceflow-industrial-run07-changeover-binding';
const BINDING_VERSION = 1;
const RUN_ID = 'RUN-07';
const ACTION_ROUTE = 'POST /queue/switch';
const ACTION_API_PATH = '/api/extrusion/queue/switch';
const HISTORICAL_BASELINE_SHA256 = '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d';
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const RUN07_POLICY_BLOCKER = 'RUN-07 bloqueada antes del POST: el backend actual no publica un allowed_actions verificable para POST /api/extrusion/queue/switch; la UI muestra Priorizar/Activar por estado de cola. No se infiere permiso desde ese control.';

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
  return Object.freeze({ ...payload, artifactSeal: Object.freeze({ algorithm: 'sha256', payloadSha256: payloadSha256(payload) }) });
}

function assertBinding(binding, expectedInstanceId) {
  if (binding?.format !== BINDING_FORMAT || binding.formatVersion !== BINDING_VERSION ||
      binding.runId !== RUN_ID || binding.status !== 'SEALED' || binding.testOnly !== true ||
      binding.fixtureClass !== 'TEST_ONLY' || binding.marker !== 'TEST_ONLY' ||
      binding.artifactSeal?.algorithm !== 'sha256' || binding.artifactSeal.payloadSha256 !== payloadSha256(binding)) {
    fail('RUN07_BINDING_SEAL_INVALID', 'RUN-07 requires a sealed, versioned TEST_ONLY binding artifact.');
  }
  const target = binding.target;
  const expectedTarget = { ...TARGET_IDENTITY, instanceId: expectedInstanceId };
  if (!UUID_PATTERN.test(String(expectedInstanceId || '')) || !target ||
      Object.entries(expectedTarget).some(([key, value]) => target[key] !== value)) {
    fail('RUN07_BINDING_TARGET_MISMATCH', 'RUN-07 binding is not bound to the exact protected industrial QA instance.');
  }
  const executionKey = String(binding.executionKey || '').toUpperCase();
  const expectedNamespace = `TFQA-ORCH-V1-RUN07-${executionKey}`;
  if (!UUID_PATTERN.test(executionKey) || binding.namespace !== expectedNamespace || binding.fixtureId !== expectedNamespace) {
    fail('RUN07_BINDING_NAMESPACE_INVALID', 'RUN-07 requires a unique UUID execution key and matching fixture namespace.');
  }
  const baseline = binding.baseline;
  if (baseline?.historicalRowCount !== 187 || baseline?.historicalSha256 !== HISTORICAL_BASELINE_SHA256 ||
      baseline?.operationalSealStatus !== 'SEALED' || !String(baseline?.operationalSealId || '').trim() ||
      !SHA256_PATTERN.test(String(baseline?.fingerprintV3 || ''))) {
    fail('RUN07_BINDING_BASELINE_INVALID', 'RUN-07 binding must reference the preserved historical baseline and a sealed operational v3 fingerprint.');
  }
  const refs = binding.references;
  const initial = refs?.initialFormula;
  const targetFormula = refs?.targetFormula;
  const activeQueue = refs?.activeQueue;
  const waitingQueue = refs?.waitingQueue;
  const positiveId = (value) => Number.isInteger(Number(value)) && Number(value) > 0;
  if (!positiveId(refs?.extruderId) || !positiveId(refs?.shiftSessionId) ||
      !initial || !targetFormula || !positiveId(initial.id) || !positiveId(targetFormula.id) ||
      Number(initial.id) === Number(targetFormula.id) ||
      [initial, targetFormula].some((formula) => formula.testOnly !== true || formula.active !== true ||
        formula.compatibleWithExtruder !== true || formula.fixtureNamespace !== expectedNamespace) ||
      !activeQueue || !waitingQueue || !positiveId(activeQueue.id) || !positiveId(waitingQueue.id) ||
      Number(activeQueue.id) === Number(waitingQueue.id) ||
      activeQueue.status !== 'ACTIVA' || waitingQueue.status !== 'EN_ESPERA' ||
      Number(activeQueue.formulaId) !== Number(initial.id) || Number(waitingQueue.formulaId) !== Number(targetFormula.id) ||
      ![activeQueue, waitingQueue].every((queue) => queue.testOnly === true && queue.fixtureNamespace === expectedNamespace &&
        typeof queue.qr === 'string' && queue.qr.startsWith(`${expectedNamespace}-`))) {
    fail('RUN07_BINDING_FIXTURE_INVALID', 'RUN-07 binding must link two active compatible TEST_ONLY formulas to distinct active/waiting queues in this namespace.');
  }
  const changeover = binding.changeover;
  const measurements = changeover?.measurements;
  const hasFiniteNumber = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  if (changeover?.sourceSnapshotVerified !== true || measurements?.provenance !== 'TEST_ONLY_SYNTHETIC' ||
      !String(measurements?.scaleReference || '').startsWith('TEST_ONLY_SCALE_') ||
      !String(measurements?.measuredAt || '').trim() ||
      !['purgeWeightKg', 'purgePercentage', 'remnantWeightKg', 'activeRemainderKg'].every((key) => hasFiniteNumber(measurements?.[key])) ||
      Number(measurements.purgeWeightKg) <= 0 || Number(measurements.purgePercentage) < 0 || Number(measurements.purgePercentage) > 100 ||
      Number(measurements.remnantWeightKg) < 0 || Number(measurements.activeRemainderKg) <= 0 ||
      Number(measurements.remnantWeightKg) > Number(measurements.activeRemainderKg) + 0.001 ||
      (Number(measurements.remnantWeightKg) > 0.001 && !['WIP', 'SCRAP_ESPECIAL'].includes(measurements.remainingMixDisposition))) {
    fail('RUN07_BINDING_MEASUREMENT_INVALID', 'RUN-07 requires explicit TEST_ONLY synthetic scale provenance, changeover weights, percentage, and remnant disposition.');
  }
  const massBalance = changeover.massBalance;
  const balanceValues = ['inputKg', 'goodOutputKg', 'scrapKg', 'remainingKg'].map((key) => Number(massBalance?.[key]));
  if (massBalance?.reconciled !== true || ['inputKg', 'goodOutputKg', 'scrapKg', 'remainingKg'].some((key) => !hasFiniteNumber(massBalance?.[key])) ||
      balanceValues.some((value) => !Number.isFinite(value) || value < 0) ||
      Math.abs(balanceValues[0] - balanceValues[1] - balanceValues[2] - balanceValues[3]) > 0.001) {
    fail('RUN07_BINDING_MASS_BALANCE_INVALID', 'RUN-07 TEST_ONLY mass-balance inputs must be explicit, nonnegative and reconcile within 0.001 kg.');
  }
  return binding;
}

function inspectAllowedActionContract(snapshot) {
  if (!Array.isArray(snapshot?.allowed_actions)) {
    return { valid: false, code: 'RUN07_ALLOWED_ACTIONS_MISSING', reason: RUN07_POLICY_BLOCKER };
  }
  const contract = snapshot.actionContract;
  if (!contract || contract.verified !== true || contract.route !== ACTION_ROUTE ||
      typeof contract.allowedAction !== 'string' || !snapshot.allowed_actions.includes(contract.allowedAction)) {
    return {
      valid: false,
      code: 'RUN07_ACTION_CONTRACT_MISMATCH',
      reason: `RUN-07 bloqueada antes del POST: allowed_actions no autoriza de forma verificable ${ACTION_ROUTE}.`,
    };
  }
  return { valid: true, code: null, reason: null, allowedAction: contract.allowedAction };
}

function assertAllowedActionContract(snapshot) {
  const result = inspectAllowedActionContract(snapshot);
  if (!result.valid) fail(result.code, result.reason);
  return result.allowedAction;
}

function assertMassBalanceReadback(outcome, binding) {
  const baseline = binding.references.initialFormula;
  const target = binding.references.targetFormula;
  const balance = outcome?.massBalance;
  const values = ['inputKg', 'goodOutputKg', 'scrapKg', 'remainingKg'].map((key) => Number(balance?.[key]));
  const expectedValues = ['inputKg', 'goodOutputKg', 'scrapKg', 'remainingKg'].map((key) => Number(binding.changeover.massBalance[key]));
  const measured = binding.changeover.measurements;
  const persistedMeasurements = outcome?.measurements;
  if (outcome?.persisted !== true || outcome.testOnly !== true || outcome.fixtureId !== binding.fixtureId ||
      outcome.changeoverPersisted !== true || Number(outcome.changeoverEventCount) !== 1 ||
      Number(outcome.initialQueueId) !== Number(binding.references.activeQueue.id) ||
      Number(outcome.targetQueueId) !== Number(binding.references.waitingQueue.id) ||
      Number(outcome.initialFormulaId) !== Number(baseline.id) || Number(outcome.targetFormulaId) !== Number(target.id) ||
      !persistedMeasurements || persistedMeasurements.provenance !== measured.provenance ||
      persistedMeasurements.scaleReference !== measured.scaleReference ||
      String(persistedMeasurements.measuredAt) !== String(measured.measuredAt) ||
      ['purgeWeightKg', 'purgePercentage', 'remnantWeightKg'].some((key) => Number(persistedMeasurements[key]) !== Number(measured[key])) ||
      balance?.reconciled !== true || values.some((value) => !Number.isFinite(value) || value < 0) ||
      values.some((value, index) => Math.abs(value - expectedValues[index]) > 0.001) ||
      Math.abs(values[0] - values[1] - values[2] - values[3]) > 0.001) {
    fail('RUN07_PERSISTED_READBACK_INVALID', 'RUN-07 persisted queue/changeover readback did not reconcile to its unique TEST_ONLY binding.');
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
  RUN07_POLICY_BLOCKER,
  canonicalJson,
  payloadSha256,
  sealBinding,
  assertBinding,
  inspectAllowedActionContract,
  assertAllowedActionContract,
  assertMassBalanceReadback,
};
