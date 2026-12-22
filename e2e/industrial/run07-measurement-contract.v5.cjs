'use strict';
// Independent TEST_ONLY scenario contract. The v3 catalog and its historical
// measurement contract remain immutable and are included by hash in v5.
const { createHash } = require('node:crypto');
const { canonicalJson } = require('./run07-production-change.visible.v3.cjs');
const { resolvePtiIngressMeasurement } = require('../../backend/src/modules/extrusion/rules/ptiIngressMeasurements');

function resolveScenarioV5(chain) {
  const scenario = chain?.document?.extensionEvidence?.scenarios?.run07;
  const catalog = chain?.document?.extensionEvidence?.fixtureCatalog?.run07;
  const old = scenario?.syntheticMeasurementContract;
  if (chain?.chainVersion !== 3 || chain?.version !== 3 || chain?.document?.status !== 'SEALED' ||
      !/^[a-f0-9]{64}$/i.test(String(chain.fileSha256 || '')) || scenario?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' ||
      old?.provenance !== 'TEST_ONLY_SYNTHETIC' || old.sourceProduction?.physicalEvidence !== false ||
      Number(old.sourceProduction?.pieces) !== 200 || Number(old.sourceProduction?.netWeightKg) !== 200 ||
      Number(old.sourceProduction?.estimatedScrapWeightKg) !== 10 || Number(old.initialQueueMassBalance?.remainingKg) !== 40) {
    throw new Error('RUN-07 v5 requires the exact historical v3 synthetic scenario.');
  }
  for (const [side, color] of [['source', 'AZUL'], ['target', 'VERDE']]) {
    const pti = catalog?.[side]?.pti;
    if (!pti || pti.code !== scenario[side]?.ptiCode || pti.color !== color || pti.is_active !== true ||
        Number(pti.unit_weight_kg) !== 1 || Number(pti.empty_spool_weight_kg) !== 0.1 || pti.unit_weight_includes_spool_tare !== true) {
      throw new Error('RUN-07 v5 requires the exact sealed PTI gross/tare profile.');
    }
  }
  const net = Number((Number(catalog.source.pti.unit_weight_kg) - Number(catalog.source.pti.empty_spool_weight_kg)).toFixed(3));
  const ingress = resolvePtiIngressMeasurement({ quantity: 200, standardUnitWeightKg: net });
  if (net !== 0.9 || ingress.netWeightKg !== 180 || 250 - ingress.netWeightKg - 10 !== 60) throw new Error('RUN-07 v5 mass balance is invalid.');
  const measurements = { ...old, remnantWeightKg: 60, activeRemainderKg: 60,
    sourceProduction: { ...old.sourceProduction, ptiUnitWeightKg: net, netWeightKg: ingress.netWeightKg },
    initialQueueMassBalance: { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60 } };
  return { ...scenario, syntheticMeasurementContract: measurements };
}

function measurementContractSha256(chain) {
  const scenario = resolveScenarioV5(chain);
  return createHash('sha256').update(canonicalJson({ format: 'traceflow-run07-synthetic-measurements', version: 5,
    parentFileSha256: chain.fileSha256, namespace: scenario.fixtureNamespace, measurements: scenario.syntheticMeasurementContract })).digest('hex');
}
module.exports = { resolveScenarioV5, measurementContractSha256 };
