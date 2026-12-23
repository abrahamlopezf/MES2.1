'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const run07 = require('./run07-production-change.visible.v2.cjs');

const INSTANCE_ID = '123e4567-e89b-42d3-a456-426614174000';
const EXECUTION_KEY = '20261214-0700-4111-8111-111111111111';
const HASH = 'a'.repeat(64);
const clone = (value) => JSON.parse(JSON.stringify(value));

function fixture() {
  const catalog = extension.buildFixtureCatalog(EXECUTION_KEY);
  const namespace = catalog.namespace;
  const sourceFormulaId = 42;
  const targetFormulaId = 43;
  const sourcePtiProductId = 52;
  const targetPtiProductId = 53;
  const sourceQueueId = 72;
  const targetQueueId = 73;
  const chainFileSha256 = 'f'.repeat(64);
  const chain = {
    version: 2,
    chainVersion: 2,
    fileSha256: chainFileSha256,
    document: {
      status: 'SEALED',
      fixtureNamespace: namespace,
      target: { instanceId: INSTANCE_ID },
      priorOperatingSeal: { fileSha256: 'b'.repeat(64) },
      finalOperatingFingerprint: { fingerprintVersion: 3, globalMasterDataSha256: HASH },
      extensionEvidence: {
        guards: { before: 60, after: 60 },
        priorHistoricalBaseline: { totalMasterRows: 187, globalMasterDataSha256: run07.HISTORICAL_BASELINE_SHA256 },
        fixtureCatalog: catalog,
        catalogScope: {
          references: { extruderId: 2 },
          run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', extruderId: 2, sourceFormulaId, targetFormulaId,
            sourcePtiProductId, targetPtiProductId },
          run06: { status: 'FIXTURE_ONLY_NOT_EXECUTED' },
        },
      },
    },
  };
  const measurements = catalog.run07.syntheticMeasurementContract;
  const binding = run07.sealBinding({
    format: run07.BINDING_FORMAT,
    formatVersion: run07.BINDING_VERSION,
    runId: 'RUN-07',
    status: 'SEALED',
    testOnly: true,
    fixtureClass: 'TEST_ONLY',
    marker: 'TEST_ONLY',
    executionKey: EXECUTION_KEY,
    namespace,
    fixtureNamespace: namespace,
    fixtureId: namespace,
    chainFileSha256,
    target: { ...TARGET_IDENTITY, instanceId: INSTANCE_ID },
    baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
      operationalSealStatus: 'SEALED', operationalSealFileSha256: 'b'.repeat(64), fingerprintV3: HASH },
    references: {
      extruderId: 2,
      shiftSessionId: 91,
      initialFormula: { id: sourceFormulaId, ptiProductId: sourcePtiProductId, active: true, testOnly: true,
        compatibleWithExtruder: true, fixtureNamespace: namespace },
      targetFormula: { id: targetFormulaId, ptiProductId: targetPtiProductId, active: true, testOnly: true,
        compatibleWithExtruder: true, fixtureNamespace: namespace },
      activeQueue: { id: sourceQueueId, formulaId: sourceFormulaId, status: 'ACTIVA', qr: 'EXT-000072',
        qrCodeId: 172, qrBatchId: 272, qrBatchCode: 'EXT-TEST-272', qrBatchNotes: `TEST_ONLY ${namespace}`,
        testOnly: true, fixtureNamespace: namespace },
      waitingQueue: { id: targetQueueId, formulaId: targetFormulaId, status: 'EN_ESPERA', qr: 'EXT-000073',
        qrCodeId: 173, qrBatchId: 273, qrBatchCode: 'EXT-TEST-273', qrBatchNotes: `TEST_ONLY ${namespace}`,
        testOnly: true, fixtureNamespace: namespace },
    },
    changeover: {
      sourceSnapshotVerified: true,
      measurements: {
        provenance: measurements.provenance,
        scaleReference: measurements.scaleReference,
        measuredAt: measurements.measuredAt,
        purgeWeightKg: measurements.purgeWeightKg,
        purgePercentage: measurements.purgePercentage,
        purgePercentageDenominatorKg: measurements.purgePercentageDenominatorKg,
        remnantWeightKg: measurements.remnantWeightKg,
        activeRemainderKg: measurements.activeRemainderKg,
        remainingMixDisposition: measurements.remainingMixDisposition,
      },
      massBalance: { reconciled: true, inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40 },
    },
  });
  return { binding, chain };
}

test('RUN-07 binding is sealed to v2 chain, target, exact formulas, and measurement catalog', () => {
  const { binding, chain } = fixture();
  assert.equal(run07.assertBinding(binding, INSTANCE_ID, chain), binding);
  assert.equal(binding.changeover.measurements.purgeWeightKg, 1.25);
  assert.equal(binding.changeover.measurements.purgePercentageDenominatorKg, 250);
  assert.equal(binding.changeover.massBalance.inputKg, 250);
  assert.equal(binding.changeover.massBalance.goodOutputKg + binding.changeover.massBalance.productionScrapKg + binding.changeover.massBalance.remainingKg, 250);
});

test('RUN-07 v2 gate fails closed on missing chain, changed namespace, measurements or target', () => {
  const { binding, chain } = fixture();
  assert.throws(() => run07.assertBinding(binding, INSTANCE_ID, { ...chain, chainVersion: 1 }), { code: 'RUN07_V2_CHAIN_INVALID' });
  const changedNamespace = clone(binding);
  changedNamespace.namespace += '-OTHER';
  assert.throws(() => run07.assertBinding(run07.sealBinding(changedNamespace), INSTANCE_ID, chain), { code: 'RUN07_BINDING_NAMESPACE_INVALID' });
  const changedMeasure = clone(binding);
  changedMeasure.changeover.measurements.purgePercentage = 4;
  assert.throws(() => run07.assertBinding(run07.sealBinding(changedMeasure), INSTANCE_ID, chain), { code: 'RUN07_BINDING_MEASUREMENT_INVALID' });
  assert.throws(() => run07.assertBinding(binding, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', chain), { code: 'RUN07_BINDING_TARGET_MISMATCH' });
});

test('RUN-07 queue binding rejects a QR without exact TEST_ONLY batch readback provenance', () => {
  const { binding, chain } = fixture();
  const missingBatchEvidence = clone(binding);
  delete missingBatchEvidence.references.activeQueue.qrBatchId;
  assert.throws(() => run07.assertBinding(run07.sealBinding(missingBatchEvidence), INSTANCE_ID, chain),
    { code: 'RUN07_BINDING_QUEUES_INVALID' });
  const wrongNamespaceBatch = clone(binding);
  wrongNamespaceBatch.references.waitingQueue.qrBatchNotes = 'TEST_ONLY unrelated namespace';
  assert.throws(() => run07.assertBinding(run07.sealBinding(wrongNamespaceBatch), INSTANCE_ID, chain),
    { code: 'RUN07_BINDING_QUEUES_INVALID' });
});

test('RUN-07 action request must carry exact sealed measurements and namespace note', () => {
  const { binding } = fixture();
  assert.equal(run07.assertActionRequest({ queue_id: 73, purge_weight_kg: 1.25, purge_percentage: 5,
    remnant_weight_kg: 40, remaining_mix_disposition: 'WIP', scrap_items: [], notes: `TEST_ONLY ${binding.namespace}` }, binding), true);
  assert.throws(() => run07.assertActionRequest({ queue_id: 73, purge_weight_kg: 1.25, purge_percentage: 4,
    remnant_weight_kg: 40, remaining_mix_disposition: 'WIP', scrap_items: [], notes: `TEST_ONLY ${binding.namespace}` }, binding),
  { code: 'RUN07_ACTION_REQUEST_MISMATCH' });
});

test('RUN-07 action capability requires the exact backend route contract', () => {
  assert.equal(run07.inspectAllowedActionContract({}).valid, false);
  assert.equal(run07.inspectAllowedActionContract({ allowed_actions: ['SWITCH_QUEUE'], actionContract: {
    verified: true, route: 'GET /queue/switch', allowedAction: 'SWITCH_QUEUE' } }).valid, false);
  assert.equal(run07.inspectAllowedActionContract({ allowed_actions: ['SWITCH_QUEUE'], actionContract: {
    verified: true, route: run07.ACTION_ROUTE, allowedAction: 'SWITCH_QUEUE' } }).valid, true);
});

test('RUN-07 requires source and target persisted balances to match before dispatch', () => {
  const { binding } = fixture();
  assert.equal(run07.assertPreActionBalances({
    source: { batch_size_kg: 250, good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 },
    target: { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 },
  }, binding), true);
  assert.throws(() => run07.assertPreActionBalances({
    source: { batch_size_kg: 250, good_output_kg: 199, total_scrap_kg: 10, remaining_mixture_kg: 40 },
    target: { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 },
  }, binding), { code: 'RUN07_PRE_ACTION_BALANCE_INVALID' });
});

test('RUN-07 persisted readback needs one committed transition and exact estimated scrap relation', () => {
  const { binding } = fixture();
  const transition = { id: 501, purge_weight_kg: 1.25, remnant_weight_kg: 40,
    from_queue_id: 72, to_queue_id: 73 };
  const log = { transition_id: 501, category: 'MEZCLA_NUEVA', reason: 'PURGA_TRANSICION_ESTIMADA',
    estimated_weight_kg: 12.5, actual_weight_kg: null,
    transition: { from_mixture_qr: binding.references.activeQueue.qr, to_mixture_qr: binding.references.waitingQueue.qr,
      notes: 'Purgante pesado: 1.250 kg. | Remanente pesado: 40.000 kg (saldo digital previo: 40.000 kg).' } };
  const queues = [
    { id: 72, status: 'CANCELADA', container_remaining_quantity_kg: 40 },
    { id: 73, status: 'ACTIVA', formula_id: 43 },
  ];
  assert.equal(run07.assertPersistedReadback({ queues, transition, scrapLogs: [log],
    sourceMassBalance: { good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 },
    targetMassBalance: { estimated_scrap_kg: 12.5, good_output_kg: 0, remaining_mixture_kg: 237.5, scrap_records_count: 1 } }, binding), true);
  assert.throws(() => run07.assertPersistedReadback({ queues, transition, scrapLogs: [log, log],
    sourceMassBalance: { good_output_kg: 200, total_scrap_kg: 10, remaining_mixture_kg: 40 },
    targetMassBalance: { estimated_scrap_kg: 12.5, good_output_kg: 0, remaining_mixture_kg: 237.5, scrap_records_count: 2 } }, binding), { code: 'RUN07_PERSISTED_READBACK_INVALID' });
});
