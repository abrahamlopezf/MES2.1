'use strict';

// Read-only RUN-07 provisioning gate and write-once binding publisher. Any
// operational preparation remains on the already existing visible UI forms.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const run07 = require('./run07-production-change.visible.v2.cjs');
const targetContract = require('./industrial-target-preflight.cjs');
const fileContract = require('./industrial-run-provisioning-04-05.v1.cjs');

const FORMAT = 'traceflow-industrial-run07-production-change-binding';
const FORMAT_VERSION = 2;
const UI_ORIGIN = 'http://127.0.0.1:5174';
const API_ORIGIN = 'http://127.0.0.1:4001';
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const READ_PATHS = Object.freeze({
  target: '/api/health/test-target',
  machines: '/api/extrusion/machines',
  queues: '/api/extrusion/queue',
  session: '/api/extrusion/shifts/session/active',
  formulas: '/api/extrusion/floor-formulas',
  wip: '/api/extrusion/wip/inventory',
  qrBatches: '/api/qr/batches?limit=500',
});

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function responseData(body) { return body?.data?.data ?? body?.data ?? body; }

function assertAuthorizedLocalAppData(localDataDir) {
  if (path.win32.normalize(String(localDataDir || '')).toLowerCase() !==
      path.win32.normalize(REQUIRED_LOCAL_APP_DATA).toLowerCase()) {
    fail('RUN07_PROVISION_LOCALAPPDATA_INVALID', 'RUN-07 provisioning requires the protected industrial store under the authorized LOCALAPPDATA path.');
  }
  return true;
}

function assertReadOnlyApiPreflight(responses = {}) {
  for (const [key, pathname] of Object.entries(READ_PATHS)) {
    if (key === 'target') continue;
    const status = Number(responses[key]?.status);
    if (status !== 200) {
      const code = status === 500 && key === 'machines'
        ? 'RUN07_MIX_BLOCKED_MACHINES_HTTP_500'
        : 'RUN07_READ_PREFLIGHT_FAILED';
      fail(code, `RUN-07 provisioning blocked before any UI write: GET ${pathname} returned HTTP ${Number.isFinite(status) ? status : 'unknown'}.`);
    }
    if (responses[key]?.success === false) {
      fail('RUN07_READ_PREFLIGHT_FAILED', `RUN-07 provisioning blocked before any UI write: GET ${pathname} returned success=false.`);
    }
  }
  const machines = responseData(responses.machines?.body);
  if (!Array.isArray(machines) || !machines.some((row) => Number(row.id) > 0 && row.code === 'EXT-02' && Number(row.machine_number) === 2)) {
    fail('RUN07_MACHINE_READBACK_INVALID', 'RUN-07 requires a successful EXT-02/id 2 machine readback before preparing a session or queue.');
  }
  const formulas = responseData(responses.formulas?.body);
  if (!Array.isArray(formulas)) fail('RUN07_FORMULA_READBACK_INVALID', 'RUN-07 formulas endpoint did not return an array.');
  const wip = responseData(responses.wip?.body);
  if (!Array.isArray(wip) && !Array.isArray(wip?.items)) {
    fail('RUN07_WIP_READBACK_INVALID', 'RUN-07 WIP endpoint did not return an inventory collection.');
  }
  const batches = responseData(responses.qrBatches?.body);
  if (!Array.isArray(batches?.items || batches)) {
    fail('RUN07_QR_BATCH_READBACK_INVALID', 'RUN-07 QR batches endpoint did not return a readback collection.');
  }
  return Object.freeze({ ready: true, machineCode: 'EXT-02', machineNumber: 2 });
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
  const batchNotes = String(batch.notes || '');
  if (!Number.isSafeInteger(Number(batch.id)) || !Number.isSafeInteger(Number(token?.qrCodeId)) ||
      String(batch.batch_code || '').trim() === '' || !batchNotes.includes('TEST_ONLY') || !batchNotes.includes(namespace)) {
    return null;
  }
  const area = String(batch.assigned_area?.code || batch.area_code || '').toUpperCase();
  if (area && area !== 'EXTRUSION') return null;
  return Object.freeze({ qrCodeId: Number(token.qrCodeId), qrBatchId: Number(batch.id),
    qrBatchCode: String(batch.batch_code), qrBatchNotes: batchNotes });
}

function findRun07QueuePair({ groups, chain, sessionId, qrBatches } = {}) {
  const document = chain?.document;
  const catalog = document?.extensionEvidence?.fixtureCatalog;
  const scope = document?.extensionEvidence?.catalogScope?.run07;
  const namespace = String(document?.fixtureNamespace || '');
  if (!catalog || !scope || scope.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !namespace || !Number(sessionId)) {
    fail('RUN07_CHAIN_OR_SESSION_INVALID', 'RUN-07 queue binding requires the sealed TEST_ONLY catalog and an already active persisted session.');
  }
  const rows = Array.isArray(groups) ? groups : [];
  const group = rows.find((row) => Number(row?.machine?.id) === Number(scope.extruderId));
  const sourceSpec = catalog.formulas?.find((formula) => formula.suffix === 'A');
  const targetSpec = catalog.formulas?.find((formula) => formula.suffix === 'B');
  if (!group || !sourceSpec || !targetSpec) fail('RUN07_QUEUE_READBACK_INVALID', 'RUN-07 requires the sealed EXT-02 formula A/B catalog and machine queue readback.');
  const allQueues = [group.active, ...(Array.isArray(group.waiting) ? group.waiting : []), ...(Array.isArray(group.paused) ? group.paused : [])].filter(Boolean);
  const source = allQueues.filter((queue) => Number(queue.formula_id) === Number(scope.sourceFormulaId) &&
    queue.status === 'ACTIVA' && queue.formula?.code === sourceSpec.code &&
    Number(queue.shift_session_id) === Number(sessionId) &&
    findBatchEvidenceForQueue(queue, qrBatches, namespace));
  const target = allQueues.filter((queue) => Number(queue.formula_id) === Number(scope.targetFormulaId) &&
    queue.status === 'EN_ESPERA' && queue.formula?.code === targetSpec.code &&
    Number(queue.shift_session_id) === Number(sessionId) &&
    findBatchEvidenceForQueue(queue, qrBatches, namespace));
  if (source.length !== 1 || target.length !== 1 || Number(source[0].extruder_id) !== Number(scope.extruderId) ||
      Number(target[0].extruder_id) !== Number(scope.extruderId) || Number(source[0].id) === Number(target[0].id)) {
    fail('RUN07_QUEUE_PAIR_NOT_UNIQUE', 'RUN-07 needs exactly one active formula A queue and one waiting formula B queue, bound to this session and v2 namespace.');
  }
  return Object.freeze({ group, source: source[0], target: target[0], sourceSpec, targetSpec, scope, namespace,
    sourceQrBatch: findBatchEvidenceForQueue(source[0], qrBatches, namespace),
    targetQrBatch: findBatchEvidenceForQueue(target[0], qrBatches, namespace) });
}

function assertProvisionedReadbacks({ target, chain, session, queueGroups, qrBatches, sourceMassBalance, targetMassBalance, expectedInstanceId } = {}) {
  const observedTarget = targetContract.assertIndustrialTargetResponse(200, { data: target }, expectedInstanceId);
  if (chain?.chainVersion !== 2 || chain?.version !== 2 || chain.document?.status !== 'SEALED' ||
      chain.document?.extensionEvidence?.guards?.before !== 60 || chain.document?.extensionEvidence?.guards?.after !== 60 ||
      chain.document?.target?.instanceId !== expectedInstanceId) {
    fail('RUN07_EXTENSION_CHAIN_INVALID', 'RUN-07 provisioning requires the exact sealed v2 chain with all 60 guards verified.');
  }
  if (!session || session.status !== 'ABIERTO' || !Number.isSafeInteger(Number(session.id))) {
    fail('RUN07_ACTIVE_SESSION_MISSING', 'RUN-07 provisioning requires an already-open persisted shift session; it will not invent a session or bypass shift policy.');
  }
  const pair = findRun07QueuePair({ groups: queueGroups, chain, sessionId: session.id, qrBatches });
  const contract = pair.scope && chain.document.extensionEvidence.fixtureCatalog.run07.syntheticMeasurementContract;
  if (!contract || Number(pair.source.container_remaining_quantity_kg) !== Number(contract.activeRemainderKg) ||
      Number(sourceMassBalance?.batch_size_kg) !== Number(contract.initialQueueMassBalance.inputKg) ||
      Number(sourceMassBalance?.good_output_kg) !== Number(contract.initialQueueMassBalance.goodOutputKg) ||
      Number(sourceMassBalance?.total_scrap_kg) !== Number(contract.initialQueueMassBalance.productionScrapKg) ||
      Number(sourceMassBalance?.remaining_mixture_kg) !== Number(contract.initialQueueMassBalance.remainingKg)) {
    fail('RUN07_SOURCE_BALANCE_NOT_SEALED', 'RUN-07 source balance does not match the explicit sealed TEST_ONLY synthetic measurement contract.');
  }
  if (Number(targetMassBalance?.batch_size_kg) !== Number(contract.purgePercentageDenominatorKg) ||
      Number(targetMassBalance?.good_output_kg) !== 0 || Number(targetMassBalance?.total_scrap_kg) !== 0 ||
      Number(targetMassBalance?.remaining_mixture_kg) !== Number(contract.purgePercentageDenominatorKg) ||
      Number(targetMassBalance?.scrap_records_count) !== 0 ||
      Number(pair.target.container_remaining_quantity_kg) !== Number(contract.purgePercentageDenominatorKg)) {
    fail('RUN07_TARGET_BALANCE_NOT_SEALED', 'RUN-07 target queue must read back its untouched 250 kg TEST_ONLY balance before binding.');
  }
  return Object.freeze({ target: observedTarget, pair, session });
}

function buildBinding({ verified, chain } = {}) {
  if (!verified?.pair || !verified?.session || !chain?.document) {
    fail('RUN07_BINDING_INPUT_INVALID', 'RUN-07 binding can be created only from complete live readbacks and the verified v2 chain.');
  }
  const { pair, session, target } = verified;
  const document = chain.document;
  const catalog = document.extensionEvidence.fixtureCatalog;
  const contract = catalog.run07.syntheticMeasurementContract;
  const formulaRef = (row, ptiProductId) => ({ id: Number(row.id), code: row.code, ptiProductId: Number(ptiProductId),
    testOnly: true, active: row.is_active !== false, compatibleWithExtruder: true, fixtureNamespace: document.fixtureNamespace });
  const queueRef = (row, qrEvidence) => ({ id: Number(row.id), formulaId: Number(row.formula_id), qr: String(row.consumption_order_qr_id),
    status: row.status, testOnly: true, fixtureNamespace: document.fixtureNamespace, ...qrEvidence });
  const historical = document.extensionEvidence.priorHistoricalBaseline;
  const payload = {
    format: run07.BINDING_FORMAT,
    formatVersion: run07.BINDING_VERSION,
    runId: run07.RUN_ID,
    status: 'SEALED',
    testOnly: true,
    fixtureClass: 'TEST_ONLY',
    marker: 'TEST_ONLY',
    executionKey: String(catalog.executionKey).toUpperCase(),
    namespace: document.fixtureNamespace,
    fixtureNamespace: document.fixtureNamespace,
    fixtureId: document.fixtureNamespace,
    chainFileSha256: chain.fileSha256,
    target: { ...targetContract.TARGET_IDENTITY, instanceId: target.instanceId },
    baseline: {
      historicalRowCount: historical.totalMasterRows,
      historicalSha256: historical.globalMasterDataSha256,
      operationalSealStatus: 'SEALED',
      operationalSealFileSha256: document.priorOperatingSeal.fileSha256,
      fingerprintV3: document.finalOperatingFingerprint.globalMasterDataSha256,
    },
    references: {
      shiftSessionId: Number(session.id),
      extruderId: Number(pair.scope.extruderId),
      initialFormula: formulaRef(pair.sourceSpec, pair.scope.sourcePtiProductId),
      targetFormula: formulaRef(pair.targetSpec, pair.scope.targetPtiProductId),
      activeQueue: queueRef(pair.source, pair.sourceQrBatch),
      waitingQueue: queueRef(pair.target, pair.targetQrBatch),
    },
    changeover: {
      sourceSnapshotVerified: true,
      measurements: {
        provenance: contract.provenance,
        scaleReference: contract.scaleReference,
        measuredAt: contract.measuredAt,
        purgeWeightKg: contract.purgeWeightKg,
        purgePercentage: contract.purgePercentage,
        purgePercentageDenominatorKg: contract.purgePercentageDenominatorKg,
        remnantWeightKg: contract.remnantWeightKg,
        activeRemainderKg: contract.activeRemainderKg,
        remainingMixDisposition: contract.remainingMixDisposition,
      },
      massBalance: {
        inputKg: contract.initialQueueMassBalance.inputKg,
        goodOutputKg: contract.initialQueueMassBalance.goodOutputKg,
        productionScrapKg: contract.initialQueueMassBalance.productionScrapKg,
        remainingKg: contract.initialQueueMassBalance.remainingKg,
        reconciled: true,
      },
    },
  };
  const binding = run07.sealBinding(payload);
  run07.assertBinding(binding, target.instanceId, chain);
  return binding;
}

function assertBindingDestination({ storeDirectory, candidateFile, workspaceRoot } = {}) {
  const resolved = fileContract.assertProtectedWriteOnceDestination({ storeDirectory, candidateFile, workspaceRoot });
  if (path.basename(resolved) !== 'run07-production-change-binding.v2.json') {
    fail('RUN07_BINDING_DESTINATION_INVALID', 'RUN-07 binding must use its exact protected write-once filename.');
  }
  return resolved;
}

function writeBindingOnce(file, binding) {
  if (binding?.format !== run07.BINDING_FORMAT || binding?.formatVersion !== FORMAT_VERSION ||
      binding?.status !== 'SEALED' || binding?.testOnly !== true || binding?.fixtureClass !== 'TEST_ONLY' ||
      binding?.artifactSeal?.algorithm !== 'sha256' || binding?.artifactSeal?.payloadSha256 !== run07.payloadSha256(binding)) {
    fail('RUN07_BINDING_SEAL_INVALID', 'Only a complete v2 TEST_ONLY binding with a valid payload seal can be written.');
  }
  const validated = binding;
  const bytes = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'EEXIST') fail('RUN07_BINDING_ALREADY_EXISTS', 'Protected RUN-07 binding exists; it was not modified.');
    throw error;
  }
  const readback = fs.readFileSync(file);
  if (!readback.equals(bytes)) fail('RUN07_BINDING_WRITE_READBACK_MISMATCH', 'Protected RUN-07 binding bytes differ from the exact sealed readback document.');
  return crypto.createHash('sha256').update(readback).digest('hex');
}

module.exports = {
  FORMAT, FORMAT_VERSION, UI_ORIGIN, API_ORIGIN, REQUIRED_LOCAL_APP_DATA, READ_PATHS,
  assertAuthorizedLocalAppData, assertReadOnlyApiPreflight, findRun07QueuePair,
  assertProvisionedReadbacks, buildBinding, assertBindingDestination, writeBindingOnce,
  responseData,
};
