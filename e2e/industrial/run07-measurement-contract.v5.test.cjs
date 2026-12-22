'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveScenarioV5, measurementContractSha256 } = require('./run07-measurement-contract.v5.cjs');
const { assertPreActionBalances } = require('./run07-production-change.visible.v5.cjs');
const { validateTransitionWeighings } = require('../../backend/src/modules/extrusion/services/shiftPolicy');

function historicalChain() {
  const pti = (code, color) => ({ code, color, is_active: true, unit_weight_kg: 1, empty_spool_weight_kg: 0.1, unit_weight_includes_spool_tare: true });
  const scenario = { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: 'TEST_ONLY:fixture',
    source: { ptiCode: 'A' }, target: { ptiCode: 'B' }, syntheticMeasurementContract: { provenance: 'TEST_ONLY_SYNTHETIC',
      remnantWeightKg: 40, activeRemainderKg: 40, sourceProduction: { physicalEvidence: false, pieces: 200, ptiUnitWeightKg: 1,
        netWeightKg: 200, estimatedScrapWeightKg: 10 }, initialQueueMassBalance: { inputKg: 250, goodOutputKg: 200, productionScrapKg: 10, remainingKg: 40 } } };
  return { chainVersion: 3, version: 3, fileSha256: 'a'.repeat(64), document: { status: 'SEALED', extensionEvidence: {
    scenarios: { run07: scenario }, fixtureCatalog: { run07: { source: { pti: pti('A', 'AZUL') }, target: { pti: pti('B', 'VERDE') } } } } } };
}

test('v5 derives net production without changing the historical v3 contract', () => {
  const chain = historicalChain();
  const original = structuredClone(chain);
  const scenario = resolveScenarioV5(chain);
  assert.deepEqual(scenario.syntheticMeasurementContract.initialQueueMassBalance, { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60 });
  assert.equal(scenario.syntheticMeasurementContract.sourceProduction.ptiUnitWeightKg, 0.9);
  assert.deepEqual(chain, original);
  assert.match(measurementContractSha256(chain), /^[a-f0-9]{64}$/);
  assert.notEqual(measurementContractSha256(chain), measurementContractSha256({ ...chain, fileSha256: 'b'.repeat(64) }));
});

test('backend transition and readback accept exactly the reconciled 60 kg remnant', () => {
  assert.deepEqual(validateTransitionWeighings({ purgeWeightKg: 1.25, expectedRemnantKg: 60, remnantWeightKg: 60 }),
    { purgeWeightKg: 1.25, remnantWeightKg: 60 });
  const binding = { changeover: { massBalance: { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60 }, measurements: { purgePercentageDenominatorKg: 250 } } };
  const source = { batch_size_kg: 250, good_output_kg: 180, total_scrap_kg: 10, remaining_mixture_kg: 60 };
  const target = { batch_size_kg: 250, good_output_kg: 0, total_scrap_kg: 0, remaining_mixture_kg: 250, scrap_records_count: 0 };
  assert.equal(assertPreActionBalances({ source, target }, binding), true);
  assert.throws(() => assertPreActionBalances({ source: { ...source, remaining_mixture_kg: 40 }, target }, binding));
});

test('v5 rejects a changed PTI profile or unsealed parent', () => {
  const chain = historicalChain();
  chain.document.extensionEvidence.fixtureCatalog.run07.source.pti.unit_weight_includes_spool_tare = false;
  assert.throws(() => resolveScenarioV5(chain));
  assert.throws(() => resolveScenarioV5({ ...historicalChain(), chainVersion: 2 }));
});
