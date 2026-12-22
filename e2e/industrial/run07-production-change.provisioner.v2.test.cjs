'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const provisioner = require('./run07-production-change.provisioner.v2.cjs');
const run07 = require('./run07-production-change.visible.v2.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const INSTANCE_ID = 'a12ef234-5678-4abc-8def-0123456789ab';
const EXECUTION_KEY = 'b12ef234-5678-4abc-8def-0123456789ab';
const NAMESPACE = `TFQA-CERT-EXT-V2-${EXECUTION_KEY}`;
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fixture() {
  const contract = {
    provenance: 'TEST_ONLY_SYNTHETIC', scaleReference: 'TEST_ONLY_SCALE_RUN07_PURGE', measuredAt: '2026-12-14T07:00:00.000Z',
    purgeWeightKg: 1.25, purgePercentage: 5, purgePercentageDenominatorKg: 250,
    remnantWeightKg: 40, activeRemainderKg: 40, remainingMixDisposition: 'WIP',
    initialQueueMassBalance: { inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40 },
  };
  const formulas = [
    { suffix: 'A', id: 41, code: 'F-EXT-CUSTOM-TESTONLY-RUN07A', is_active: true },
    { suffix: 'B', id: 42, code: 'F-EXT-CUSTOM-TESTONLY-RUN07B', is_active: true },
  ];
  const chainDocument = {
    status: 'SEALED', fixtureNamespace: NAMESPACE,
    target: { instanceId: INSTANCE_ID },
    priorOperatingSeal: { fileSha256: HASH('prior seal') },
    finalOperatingFingerprint: { fingerprintVersion: 3, globalMasterDataSha256: HASH('v3') },
    extensionEvidence: {
      guards: { before: 60, after: 60 },
      priorHistoricalBaseline: { totalMasterRows: 187, globalMasterDataSha256: run07.HISTORICAL_BASELINE_SHA256 },
      fixtureCatalog: { executionKey: EXECUTION_KEY, namespace: NAMESPACE, formulas,
        run07: { syntheticMeasurementContract: contract } },
      catalogScope: {
        references: { extruderId: 2 },
        run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', extruderId: 2, sourceFormulaId: 41,
          targetFormulaId: 42, sourcePtiProductId: 51, targetPtiProductId: 52 },
        run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED' },
      },
    },
  };
  const chain = { document: chainDocument, chainVersion: 2, version: 2, fileSha256: HASH('chain file') };
  const sourceQueue = { id: 601, extruder_id: 2, shift_session_id: 700, formula_id: 41, status: 'ACTIVA',
    consumption_order_qr_id: 'EXT-000001', container_remaining_quantity_kg: 40,
    formula: { code: formulas[0].code } };
  const targetQueue = { id: 602, extruder_id: 2, shift_session_id: 700, formula_id: 42, status: 'EN_ESPERA',
    consumption_order_qr_id: 'EXT-000002', container_remaining_quantity_kg: 250,
    formula: { code: formulas[1].code } };
  const qrBatches = [
    { id: 801, batch_code: 'EXT-TEST-801', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' },
      tokens: [{ qrCodeId: 901, industrialCode: 'EXT-000001', status: 'USED' }] },
    { id: 802, batch_code: 'EXT-TEST-802', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' },
      tokens: [{ qrCodeId: 902, industrialCode: 'EXT-000002', status: 'USED' }] },
  ];
  const target = { ...TARGET_IDENTITY, verified: true, instanceId: INSTANCE_ID };
  const sourceMassBalance = { batch_size_kg: 250, good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 };
  const targetMassBalance = { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 };
  const verified = provisioner.assertProvisionedReadbacks({ target, chain,
    session: { id: 700, status: 'ABIERTO' },
    queueGroups: [{ machine: { id: 2 }, active: sourceQueue, waiting: [targetQueue], paused: [] }], qrBatches,
    sourceMassBalance, targetMassBalance, expectedInstanceId: INSTANCE_ID });
  return { chain, verified, sourceQueue, targetQueue, sourceMassBalance, targetMassBalance };
}

test('RUN-07 provisioning fails closed on the observed generic machines HTTP 500 before UI writes', () => {
  const responses = {
    machines: { status: 500, success: false },
    queues: { status: 200, success: true, body: { data: [] } },
    session: { status: 200, success: true, body: { data: { status: 'ABIERTO', id: 1 } } },
    formulas: { status: 200, success: true, body: { data: [] } },
    wip: { status: 200, success: true, body: { data: [] } },
    qrBatches: { status: 200, success: true, body: { data: { items: [] } } },
  };
  assert.throws(() => provisioner.assertReadOnlyApiPreflight(responses), (error) => {
    assert.equal(error.code, 'RUN07_MIX_BLOCKED_MACHINES_HTTP_500');
    assert.match(error.message, /GET \/api\/extrusion\/machines returned HTTP 500/);
    return true;
  });
});

test('RUN-07 requires successful machine, formula, queue, session, and WIP GETs before UI writes', () => {
  const responses = {
    machines: { status: 200, success: true, body: { data: [{ id: 2, code: 'EXT-02', machine_number: 2 }] } },
    queues: { status: 200, success: true, body: { data: [] } },
    session: { status: 200, success: true, body: { data: { status: 'ABIERTO', id: 1 } } },
    formulas: { status: 200, success: true, body: { data: [] } },
    wip: { status: 200, success: true, body: { data: [] } },
    qrBatches: { status: 200, success: true, body: { data: { items: [] } } },
  };
  assert.deepEqual(provisioner.assertReadOnlyApiPreflight(responses), { ready: true, machineCode: 'EXT-02', machineNumber: 2 });
  responses.queues.status = 403;
  assert.throws(() => provisioner.assertReadOnlyApiPreflight(responses), { code: 'RUN07_READ_PREFLIGHT_FAILED' });
});

test('RUN-07 binding is made only from persisted queue and exact mass-balance readbacks', () => {
  const { chain, verified } = fixture();
  const binding = provisioner.buildBinding({ verified, chain });
  assert.equal(run07.assertBinding(binding, INSTANCE_ID, chain), binding);
  assert.equal(binding.references.activeQueue.status, 'ACTIVA');
  assert.equal(binding.references.waitingQueue.status, 'EN_ESPERA');
  assert.equal(binding.references.activeQueue.qr, 'EXT-000001');
  assert.equal(binding.references.activeQueue.qrBatchNotes.includes(NAMESPACE), true);
  assert.equal(binding.references.waitingQueue.qr, 'EXT-000002');
  assert.equal(binding.changeover.massBalance.inputKg, 250);
  assert.equal(binding.changeover.massBalance.goodOutputKg, 200);
  assert.equal(binding.changeover.massBalance.productionScrapKg, 10);
  assert.equal(binding.changeover.massBalance.remainingKg, 40);
  assert.throws(() => provisioner.assertProvisionedReadbacks({
    target: { ...TARGET_IDENTITY, verified: true, instanceId: INSTANCE_ID }, chain,
    session: { id: 700, status: 'ABIERTO' },
    queueGroups: [{ machine: { id: 2 }, active: { id: 601, extruder_id: 2, shift_session_id: 700,
      formula_id: 41, status: 'ACTIVA', consumption_order_qr_id: 'EXT-000001', formula: { code: 'F-EXT-CUSTOM-TESTONLY-RUN07A' } },
      waiting: [{ id: 602, extruder_id: 2, shift_session_id: 700, formula_id: 42,
        status: 'EN_ESPERA', consumption_order_qr_id: 'EXT-000002', formula: { code: 'F-EXT-CUSTOM-TESTONLY-RUN07B' } }] }],
    qrBatches: [
      { id: 801, batch_code: 'EXT-TEST-801', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' }, tokens: [{ qrCodeId: 901, industrialCode: 'EXT-000001' }] },
      { id: 802, batch_code: 'EXT-TEST-802', notes: `TEST_ONLY ${NAMESPACE}`, assigned_area: { code: 'EXTRUSION' }, tokens: [{ qrCodeId: 902, industrialCode: 'EXT-000002' }] },
    ],
    sourceMassBalance: { ...verified.pair.source, batch_size_kg: 251 },
    targetMassBalance: { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 },
    expectedInstanceId: INSTANCE_ID,
  }), { code: 'RUN07_SOURCE_BALANCE_NOT_SEALED' });
});

test('RUN-07 binding destination is protected and write-once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-run07-binding-'));
  const store = path.join(root, 'protected');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(store); fs.mkdirSync(workspace);
  try {
    const file = path.join(store, 'run07-production-change-binding.v2.json');
    assert.equal(provisioner.assertBindingDestination({ storeDirectory: store, candidateFile: file, workspaceRoot: workspace }), file);
    const binding = provisioner.buildBinding(fixture());
    const digest = provisioner.writeBindingOnce(file, binding);
    assert.equal(digest, HASH(fs.readFileSync(file)));
    assert.throws(() => provisioner.writeBindingOnce(file, binding), { code: 'RUN07_BINDING_ALREADY_EXISTS' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).artifactSeal.payloadSha256, binding.artifactSeal.payloadSha256);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
