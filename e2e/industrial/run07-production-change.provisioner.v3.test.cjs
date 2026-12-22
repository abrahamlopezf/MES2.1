'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const provisioner = require('./run07-production-change.provisioner.v3.cjs');
const run07 = require('./run07-production-change.visible.v3.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const INSTANCE_ID = 'a12ef234-5678-4abc-8def-0123456789ab';
const EXECUTION_KEY = 'b12ef234-5678-4abc-8def-0123456789ab';
const NAMESPACE = `TFQA-CERT-RUN07-V3-${EXECUTION_KEY}`;
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fixture() {
  const contract = {
    provenance: 'TEST_ONLY_SYNTHETIC', scaleReference: 'TEST_ONLY_SCALE_RUN07_PURGE', measuredAt: '2026-12-14T07:00:00.000Z',
    purgeWeightKg: 1.25, purgePercentage: 5, purgePercentageDenominatorKg: 250,
    estimatedIncomingMixTransitionScrapKg: 12.5, remnantWeightKg: 40, activeRemainderKg: 40,
    remainingMixDisposition: 'WIP',
    sourceProduction: { physicalEvidence: false, provenance: 'TEST_ONLY_SYNTHETIC', ptiUnitWeightKg: 1,
      pieces: 200, netWeightKg: 200, estimatedScrapWeightKg: 10, scrapReason: 'DESPERDICIO_OPERATIVO',
      rackCapacityPieces: 100, rackCount: 2 },
    initialQueueMassBalance: { inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40 },
  };
  const scenario = {
    status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: NAMESPACE, executionKey: EXECUTION_KEY,
    extruderId: 2, extruderCode: 'EXT-02',
    source: { formulaId: 41, formulaCode: 'F-EXT-CUSTOM-TESTONLY-RUN07A-AZUL-V3', ptiProductId: 51,
      ptiCode: 'TEST_ONLY_RUN07_V3_PTI_A_AZUL', color: 'AZUL', batchSizeKg: 250, containerCount: 1 },
    target: { formulaId: 42, formulaCode: 'F-EXT-CUSTOM-TESTONLY-RUN07B-VERDE-V3', ptiProductId: 52,
      ptiCode: 'TEST_ONLY_RUN07_V3_PTI_B_VERDE', color: 'VERDE', batchSizeKg: 250, containerCount: 1 },
    references: { sourceFormulaId: 41, targetFormulaId: 42, sourcePtiProductId: 51, targetPtiProductId: 52,
      materialIds: [61, 62, 63, 64, 65, 66] },
    syntheticMeasurementContract: contract,
  };
  const chain = {
    version: 3, chainVersion: 3, fileSha256: HASH('extension v3'),
    document: {
      status: 'SEALED', fixtureNamespace: NAMESPACE, executionKey: EXECUTION_KEY,
      target: { ...TARGET_IDENTITY, instanceId: INSTANCE_ID },
      priorOperatingSeal: { fileSha256: HASH('prior operating seal') },
      finalOperatingFingerprint: { fingerprintVersion: 3, globalMasterDataSha256: HASH('operational v3') },
      extensionEvidence: {
        executionKey: EXECUTION_KEY,
        guards: { before: 60, after: 60 },
        priorHistoricalBaseline: { totalMasterRows: 187, globalMasterDataSha256: run07.HISTORICAL_BASELINE_SHA256 },
        scenarios: { run07: scenario },
      },
    },
  };
  const sourceQueue = { id: 601, extruder_id: 2, shift_session_id: 700, formula_id: 41, status: 'ACTIVA',
    consumption_order_qr_id: 'EXT-000001', container_remaining_quantity_kg: 40,
    formula: { code: scenario.source.formulaCode } };
  const targetQueue = { id: 602, extruder_id: 2, shift_session_id: 700, formula_id: 42, status: 'EN_ESPERA',
    consumption_order_qr_id: 'EXT-000002', container_remaining_quantity_kg: 250,
    formula: { code: scenario.target.formulaCode } };
  const qrBatches = [
    { id: 801, batch_code: 'EXT-TEST-801', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' },
      tokens: [{ qrCodeId: 901, industrialCode: 'EXT-000001', status: 'USED' }] },
    { id: 802, batch_code: 'EXT-TEST-802', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' },
      tokens: [{ qrCodeId: 902, industrialCode: 'EXT-000002', status: 'USED' }] },
  ];
  const target = { ...TARGET_IDENTITY, verified: true, instanceId: INSTANCE_ID };
  const sourceMassBalance = { batch_size_kg: 250, good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 };
  const targetMassBalance = { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 };
  const verified = provisioner.assertProvisionedReadbacks({ target, chain, session: { id: 700, status: 'ABIERTO' },
    supervisor: { userId: 711, role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION', permissions: ['extrusion.formulas.manage', 'qr.read'] },
    queueGroups: [{ machine: { id: 2 }, active: sourceQueue, waiting: [targetQueue], paused: [] }], qrBatches,
    sourceMassBalance, targetMassBalance, expectedInstanceId: INSTANCE_ID });
  return { chain, verified, sourceQueue, targetQueue, sourceMassBalance, targetMassBalance, scenario };
}

test('RUN-07 v3 binding requires sealed scenario refs, exact queues, and reconciled balances', () => {
  const { chain, verified } = fixture();
  const binding = provisioner.buildBinding({ verified, chain });
  assert.equal(run07.assertBinding(binding, INSTANCE_ID, chain), binding);
  assert.equal(binding.formatVersion, 3);
  assert.equal(binding.references.initialFormula.color, 'AZUL');
  assert.equal(binding.references.targetFormula.color, 'VERDE');
  assert.equal(binding.references.supervisorUserId, 711);
  assert.deepEqual(binding.fixtureReferences.materialIds, [61, 62, 63, 64, 65, 66]);
  assert.equal(binding.changeover.massBalance.inputKg, 250);
  assert.equal(binding.changeover.massBalance.goodOutputKg, 200);
  assert.equal(binding.changeover.massBalance.productionScrapKg, 10);
  assert.equal(binding.changeover.massBalance.remainingKg, 40);
});

test('RUN-07 v3 fails closed for a non-v3 chain, a wrong queue namespace, or duplicate A queue', () => {
  const { chain, sourceQueue, targetQueue, scenario } = fixture();
  const wrongVersion = { ...chain, version: 2, chainVersion: 2 };
  assert.throws(() => provisioner.findRun07QueuePair({ groups: [], chain: wrongVersion, sessionId: 700, qrBatches: [] }),
    { code: 'RUN07_CHAIN_OR_SESSION_INVALID' });
  const wrongNamespace = [{ id: 801, batch_code: 'EXT-TEST-801', notes: 'TEST_ONLY wrong namespace',
    tokens: [{ qrCodeId: 901, industrialCode: sourceQueue.consumption_order_qr_id }] }];
  assert.throws(() => provisioner.findRun07QueuePair({
    groups: [{ machine: { id: 2 }, active: sourceQueue, waiting: [targetQueue] }], chain, sessionId: 700, qrBatches: wrongNamespace,
  }), { code: 'RUN07_QUEUE_PAIR_NOT_UNIQUE' });
  assert.equal(scenario.status, 'FIXTURE_ONLY_NOT_EXECUTED');
  const duplicateSource = { ...sourceQueue, id: 603, consumption_order_qr_id: 'EXT-000003' };
  assert.throws(() => provisioner.findRun07QueuePair({
    groups: [{ machine: { id: 2 }, active: sourceQueue, waiting: [targetQueue, duplicateSource] }],
    chain, sessionId: 700,
    qrBatches: [
      { id: 801, batch_code: 'EXT-TEST-801', notes: `TEST_ONLY ${NAMESPACE}`, tokens: [{ qrCodeId: 901, industrialCode: 'EXT-000001' }] },
      { id: 802, batch_code: 'EXT-TEST-802', notes: `TEST_ONLY ${NAMESPACE}`, tokens: [{ qrCodeId: 902, industrialCode: 'EXT-000002' }] },
      { id: 803, batch_code: 'EXT-TEST-803', notes: `TEST_ONLY ${NAMESPACE}`, tokens: [{ qrCodeId: 903, industrialCode: 'EXT-000003' }] },
    ],
  }), { code: 'RUN07_QUEUE_PAIR_NOT_UNIQUE' });
});

test('RUN-07 v3 rejects measurement or queue-balance drift before binding', () => {
  const { chain, sourceQueue, targetQueue, scenario } = fixture();
  const groups = [{ machine: { id: 2 }, active: sourceQueue, waiting: [targetQueue] }];
  const qrBatches = [
    { id: 801, batch_code: 'EXT-TEST-801', notes: `TEST_ONLY ${NAMESPACE}`, tokens: [{ qrCodeId: 901, industrialCode: 'EXT-000001' }] },
    { id: 802, batch_code: 'EXT-TEST-802', notes: `TEST_ONLY ${NAMESPACE}`, tokens: [{ qrCodeId: 902, industrialCode: 'EXT-000002' }] },
  ];
  assert.throws(() => provisioner.assertProvisionedReadbacks({ target: { ...TARGET_IDENTITY, verified: true, instanceId: INSTANCE_ID }, chain,
    session: { id: 700, status: 'ABIERTO' },
    supervisor: { userId: 711, role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION', permissions: ['extrusion.formulas.manage', 'qr.read'] },
    queueGroups: groups, qrBatches,
    sourceMassBalance: { batch_size_kg: 251, good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 },
    targetMassBalance: { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 },
    expectedInstanceId: INSTANCE_ID }), { code: 'RUN07_SOURCE_BALANCE_NOT_SEALED' });
  scenario.syntheticMeasurementContract.purgePercentage = 6;
  assert.throws(() => run07.assertBinding(provisioner.buildBinding({
    verified: { pair: provisioner.findRun07QueuePair({ groups, chain, sessionId: 700, qrBatches }),
      session: { id: 700, status: 'ABIERTO' },
      supervisor: { userId: 711, role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION', permissions: ['extrusion.formulas.manage', 'qr.read'] },
      target: { ...TARGET_IDENTITY, verified: true, instanceId: INSTANCE_ID } }, chain,
  }), INSTANCE_ID, chain), { code: 'RUN07_BINDING_MEASUREMENT_INVALID' });
});

test('RUN-07 v3 protected binding file is write-once and stays outside the workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-run07-v3-binding-'));
  const store = path.join(root, 'protected');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(store); fs.mkdirSync(workspace);
  try {
    const file = path.join(store, 'run07-production-change-binding.v3.json');
    assert.equal(provisioner.assertBindingDestination({ storeDirectory: store, candidateFile: file, workspaceRoot: workspace }), file);
    const { chain, verified } = fixture();
    const binding = provisioner.buildBinding({ verified, chain });
    const digest = provisioner.writeBindingOnce(file, binding);
    assert.equal(digest, HASH(fs.readFileSync(file)));
    assert.throws(() => provisioner.writeBindingOnce(file, binding), { code: 'RUN07_BINDING_ALREADY_EXISTS' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).artifactSeal.payloadSha256, binding.artifactSeal.payloadSha256);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
