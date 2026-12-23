'use strict';

// Read-only RUN-07 v3 provisioning gate and write-once binding publisher. It
// consumes the protected v3 seal and persisted UI readbacks; it never writes DB.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const run07 = require('./run07-production-change.visible.v5.cjs');
const targetContract = require('./industrial-target-preflight.cjs');
const fileContract = require('./industrial-run-provisioning-04-05.v1.cjs');
const baseProvisioner = require('./run07-production-change.provisioner.v2.cjs');

const FORMAT = 'traceflow-industrial-run07-production-change-binding';
const FORMAT_VERSION = 5;
const UI_ORIGIN = baseProvisioner.UI_ORIGIN;
const API_ORIGIN = baseProvisioner.API_ORIGIN;
const REQUIRED_LOCAL_APP_DATA = baseProvisioner.REQUIRED_LOCAL_APP_DATA;
const READ_PATHS = baseProvisioner.READ_PATHS;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function responseData(body) { return body?.data?.data ?? body?.data ?? body; }

function assertAuthorizedLocalAppData(localDataDir) {
  return baseProvisioner.assertAuthorizedLocalAppData(localDataDir);
}

function assertReadOnlyApiPreflight(responses = {}) {
  return baseProvisioner.assertReadOnlyApiPreflight(responses);
}

function batchRows(payload) {
  const rows = responseData(payload);
  return Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : [];
}

function findBatchEvidenceForQueue(queue, batches, namespace) {
  const qr = String(queue?.consumption_order_qr_id || '');
  const matches = batchRows(batches).filter((batch) => Array.isArray(batch?.tokens) && batch.tokens.some((token) =>
    String(token?.industrialCode || token?.qr_code || '').toUpperCase() === qr.toUpperCase()));
  if (matches.length !== 1) return null;
  const batch = matches[0];
  const token = batch.tokens.find((row) => String(row?.industrialCode || row?.qr_code || '').toUpperCase() === qr.toUpperCase());
  const notes = String(batch.notes || '');
  if (!Number.isSafeInteger(Number(batch.id)) || !Number.isSafeInteger(Number(token?.qrCodeId)) ||
      String(batch.batch_code || '').trim() === '' || !notes.includes('TEST_ONLY') || !notes.includes(namespace)) return null;
  const area = String(batch.assigned_area?.code || batch.area_code || '').toUpperCase();
  if (area && area !== 'EXTRUSION') return null;
  return Object.freeze({ qrCodeId: Number(token.qrCodeId), qrBatchId: Number(batch.id),
    qrBatchCode: String(batch.batch_code), qrBatchNotes: notes });
}

function findRun07QueuePair({ groups, chain, sessionId, qrBatches } = {}) {
  const scenario = run07.scenarioFor(chain);
  const namespace = String(scenario?.fixtureNamespace || '');
  if (chain?.chainVersion !== 3 || chain?.version !== 3 || chain.document?.status !== 'SEALED' ||
      chain.document?.extensionEvidence?.guards?.before !== 60 || chain.document?.extensionEvidence?.guards?.after !== 60 ||
      !scenario || scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !namespace || !Number(sessionId)) {
    fail('RUN07_CHAIN_OR_SESSION_INVALID', 'RUN-07 queue binding requires the sealed v3 TEST_ONLY catalog and an already active persisted session.');
  }
  const rows = Array.isArray(groups) ? groups : [];
  const group = rows.find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
  if (!group || scenario.extruderCode !== 'EXT-02') fail('RUN07_QUEUE_READBACK_INVALID', 'RUN-07 requires the sealed v3 EXT-02 source/target contract and machine queue readback.');
  const allQueues = [group.active, ...(Array.isArray(group.waiting) ? group.waiting : []), ...(Array.isArray(group.paused) ? group.paused : [])].filter(Boolean);
  const source = allQueues.filter((queue) => Number(queue.formula_id) === Number(scenario.source?.formulaId) &&
    queue.status === 'ACTIVA' && queue.formula?.code === scenario.source?.formulaCode &&
    Number(queue.shift_session_id) === Number(sessionId) && findBatchEvidenceForQueue(queue, qrBatches, namespace));
  const target = allQueues.filter((queue) => Number(queue.formula_id) === Number(scenario.target?.formulaId) &&
    queue.status === 'EN_ESPERA' && queue.formula?.code === scenario.target?.formulaCode &&
    Number(queue.shift_session_id) === Number(sessionId) && findBatchEvidenceForQueue(queue, qrBatches, namespace));
  if (source.length !== 1 || target.length !== 1 || allQueues.length !== 2 || group.active?.id == null ||
      group.waiting?.length !== 1 || group.paused?.length > 0 || Number(group.waiting[0]?.id) !== Number(target[0]?.id) ||
      Number(source[0].extruder_id) !== Number(scenario.extruderId) ||
      Number(target[0].extruder_id) !== Number(scenario.extruderId) || Number(source[0].id) === Number(target[0].id) ||
      String(source[0].consumption_order_qr_id || '').toUpperCase() === String(target[0].consumption_order_qr_id || '').toUpperCase() ||
      Number(source[0].container_remaining_quantity_kg) !== Number(scenario.syntheticMeasurementContract?.activeRemainderKg) ||
      Number(target[0].container_remaining_quantity_kg) !== Number(scenario.target?.batchSizeKg)) {
    fail('RUN07_QUEUE_PAIR_NOT_UNIQUE', 'RUN-07 needs exactly one active A queue and one waiting B queue bound to the v3 namespace and current session.');
  }
  return Object.freeze({ group, source: source[0], target: target[0], sourceSpec: scenario.source, targetSpec: scenario.target,
    scope: scenario, namespace, sourceQrBatch: findBatchEvidenceForQueue(source[0], qrBatches, namespace),
    targetQrBatch: findBatchEvidenceForQueue(target[0], qrBatches, namespace) });
}

function assertTargetHealthReadback(response,expectedInstanceId) {
  return targetContract.assertIndustrialTargetResponse(response?.status,response?.body,expectedInstanceId);
}
function assertProvisionedReadbacks({ targetHealthResponse, chain, session, supervisor, queueGroups, qrBatches, sourceMassBalance, targetMassBalance, expectedInstanceId } = {}) {
  const observedTarget = assertTargetHealthReadback(targetHealthResponse,expectedInstanceId);
  if (chain?.chainVersion !== 3 || chain?.version !== 3 || chain.document?.status !== 'SEALED' ||
      chain.document?.extensionEvidence?.guards?.before !== 60 || chain.document?.extensionEvidence?.guards?.after !== 60 ||
      chain.document?.target?.instanceId !== expectedInstanceId || !run07.scenarioFor(chain)) {
    fail('RUN07_EXTENSION_CHAIN_INVALID', 'RUN-07 provisioning requires the exact sealed v3 chain with all 60 guards verified.');
  }
  if (!session || session.status !== 'ABIERTO' || !Number.isSafeInteger(Number(session.id))) {
    fail('RUN07_ACTIVE_SESSION_MISSING', 'RUN-07 provisioning requires an already-open persisted shift session; it will not invent a session or bypass shift policy.');
  }
  if (!Number.isSafeInteger(Number(supervisor?.userId)) || Number(supervisor.userId) <= 0 ||
      supervisor.role !== 'SUPERVISOR_EXTRUSION' || supervisor.area !== 'EXTRUSION' ||
      !Array.isArray(supervisor.permissions) || !supervisor.permissions.includes('extrusion.formulas.manage') ||
      !supervisor.permissions.includes('qr.read')) {
    fail('RUN07_SUPERVISOR_IDENTITY_INVALID', 'RUN-07 binding requires the authenticated supervisor /auth/me role, area, identity, and effective permission readback.');
  }
  const pair = findRun07QueuePair({ groups: queueGroups, chain, sessionId: session.id, qrBatches });
  const contract = pair.scope.syntheticMeasurementContract;
  if (Number(sourceMassBalance?.batch_size_kg) !== Number(contract.initialQueueMassBalance.inputKg) ||
      Number(sourceMassBalance?.good_output_kg) !== Number(contract.initialQueueMassBalance.goodOutputKg) ||
      Number(sourceMassBalance?.total_scrap_kg) !== Number(contract.initialQueueMassBalance.productionScrapKg) ||
      Number(sourceMassBalance?.remaining_mixture_kg) !== Number(contract.initialQueueMassBalance.remainingKg)) {
    fail('RUN07_SOURCE_BALANCE_NOT_SEALED', 'RUN-07 source balance does not match the explicit sealed TEST_ONLY synthetic measurement contract.');
  }
  if (Number(targetMassBalance?.batch_size_kg) !== Number(pair.targetSpec.batchSizeKg) ||
      Number(targetMassBalance?.good_output_kg) !== 0 || Number(targetMassBalance?.total_scrap_kg) !== 0 ||
      Number(targetMassBalance?.remaining_mixture_kg) !== Number(pair.targetSpec.batchSizeKg) ||
      Number(targetMassBalance?.scrap_records_count) !== 0 ||
      Number(pair.target.container_remaining_quantity_kg) !== Number(pair.targetSpec.batchSizeKg)) {
    fail('RUN07_TARGET_BALANCE_NOT_SEALED', 'RUN-07 target queue must read back its untouched 250 kg TEST_ONLY balance before binding.');
  }
  return Object.freeze({ target: observedTarget, pair, session, supervisor: Object.freeze({ ...supervisor }) });
}

function buildBinding({ verified, chain, operatingSeal } = {}) {
  if (!verified?.pair || !verified?.session || !verified?.supervisor || !chain?.document) {
    fail('RUN07_BINDING_INPUT_INVALID', 'RUN-07 binding can be created only from complete live readbacks and the verified v3 chain.');
  }
  const { pair, session, target } = verified;
  const document = chain.document;
  const scenario = run07.scenarioFor(chain);
  const contract = scenario.syntheticMeasurementContract;
  const formulaRef = (row) => ({ id: Number(row.formulaId), code: row.formulaCode, ptiProductId: Number(row.ptiProductId),
    ptiCode: row.ptiCode, color: row.color, batchSizeKg: Number(row.batchSizeKg), containerCount: Number(row.containerCount),
    testOnly: true, active: true, compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace });
  const queueRef = (row, qrEvidence) => ({ id: Number(row.id), formulaId: Number(row.formula_id), qr: String(row.consumption_order_qr_id),
    status: row.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace, ...qrEvidence });
  const historical = run07.historicalBaseline(document);
  const executionKey = String(scenario.executionKey || document.extensionEvidence.executionKey || document.executionKey || '').toUpperCase();
  const payload = {
    format: run07.BINDING_FORMAT,
    formatVersion: run07.BINDING_VERSION,
    runId: run07.RUN_ID,
    status: 'SEALED', testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', executionKey,
    namespace: scenario.fixtureNamespace, fixtureNamespace: scenario.fixtureNamespace, fixtureId: scenario.fixtureNamespace,
    chainFileSha256: chain.fileSha256,
    measurementContractSha256: require('./run07-measurement-contract.v5.cjs').measurementContractSha256(chain),
    target: { ...targetContract.TARGET_IDENTITY, instanceId: target.instanceId },
    baseline: {
      historicalRowCount: Number(historical.totalMasterRows), historicalSha256: historical.globalMasterDataSha256,
      operationalSealStatus: 'SEALED', operationalSealFileSha256: document.priorOperatingSeal.fileSha256,
      fingerprintV3: document.finalOperatingFingerprint.globalMasterDataSha256,
      operationalSealV5:run07.operationalSealReference(operatingSeal,chain,target.instanceId),
    },
    fixtureReferences: { materialIds: scenario.references.materialIds.map(Number) },
    references: {
      shiftSessionId: Number(session.id), supervisorUserId: Number(verified.supervisor.userId), extruderId: Number(scenario.extruderId),
      initialFormula: formulaRef(scenario.source), targetFormula: formulaRef(scenario.target),
      activeQueue: queueRef(pair.source, pair.sourceQrBatch), waitingQueue: queueRef(pair.target, pair.targetQrBatch),
    },
    changeover: {
      sourceSnapshotVerified: true,
      sourceProduction: contract.sourceProduction,
      measurements: {
        provenance: contract.provenance, scaleReference: contract.scaleReference, measuredAt: contract.measuredAt,
        purgeWeightKg: contract.purgeWeightKg, purgePercentage: contract.purgePercentage,
        purgePercentageDenominatorKg: contract.purgePercentageDenominatorKg, remnantWeightKg: contract.remnantWeightKg,
        activeRemainderKg: contract.activeRemainderKg, remainingMixDisposition: contract.remainingMixDisposition,
      },
      massBalance: {
        inputKg: contract.initialQueueMassBalance.inputKg, goodOutputKg: contract.initialQueueMassBalance.goodOutputKg,
        productionScrapKg: contract.initialQueueMassBalance.productionScrapKg, remainingKg: contract.initialQueueMassBalance.remainingKg,
        reconciled: true,
      },
    },
  };
  const binding = run07.sealBinding(payload);
  run07.assertBinding(binding, target.instanceId, chain, operatingSeal);
  return binding;
}

function assertBindingDestination({ storeDirectory, candidateFile, workspaceRoot } = {}) {
  const resolved = fileContract.assertProtectedWriteOnceDestination({ storeDirectory, candidateFile, workspaceRoot });
  if (path.basename(resolved) !== 'run07-production-change-binding.v5.json') {
    fail('RUN07_BINDING_DESTINATION_INVALID', 'RUN-07 v3 binding must use its exact protected write-once filename.');
  }
  return resolved;
}

function writeBindingOnce(file, binding) {
  if (binding?.format !== run07.BINDING_FORMAT || binding?.formatVersion !== FORMAT_VERSION || binding?.status !== 'SEALED' ||
      binding?.testOnly !== true || binding?.fixtureClass !== 'TEST_ONLY' || binding?.artifactSeal?.algorithm !== 'sha256' ||
      binding?.artifactSeal?.payloadSha256 !== run07.payloadSha256(binding)) {
    fail('RUN07_BINDING_SEAL_INVALID', 'Only a complete v3 TEST_ONLY binding with a valid payload seal can be written.');
  }
  const bytes = Buffer.from(`${JSON.stringify(binding, null, 2)}\n`, 'utf8');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'EEXIST') fail('RUN07_BINDING_ALREADY_EXISTS', 'Protected RUN-07 v3 binding exists; it was not modified.');
    throw error;
  }
  const readback = fs.readFileSync(file);
  if (!readback.equals(bytes)) fail('RUN07_BINDING_WRITE_READBACK_MISMATCH', 'Protected RUN-07 v3 binding bytes differ from the exact sealed readback document.');
  return crypto.createHash('sha256').update(readback).digest('hex');
}

module.exports = {
  FORMAT, FORMAT_VERSION, UI_ORIGIN, API_ORIGIN, REQUIRED_LOCAL_APP_DATA, READ_PATHS,
  assertAuthorizedLocalAppData, assertReadOnlyApiPreflight, findRun07QueuePair, assertProvisionedReadbacks, assertTargetHealthReadback,
  buildBinding, assertBindingDestination, writeBindingOnce, responseData,
};
