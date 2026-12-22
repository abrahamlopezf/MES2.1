'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run20 = require('./run20-visible-ui.v1.cjs');

const FIXTURE_ID = 'TF-RUN-20-50F31C3B-7621-4F72-9975-5CA9DF29E120';
const NAMESPACE = `TEST_ONLY:${FIXTURE_ID}`;
const plan = {
  runId: 'RUN-20', fixtureId: FIXTURE_ID, status: 'READY_FOR_TARGET_PREFLIGHT', namespace: NAMESPACE,
  fixtureValues: { testOnly: true, sourceRoll: { testOnly: true, meters: 100, weightKg: 20, widthCm: 150 }, scrapMeters: 0, scrapWeightKg: 0,
    specification: { coatingGrammageGPerM2: 1, standardOutputMeters: 100, standardWastePercentage: 0,
      materials: [{ testOnly: true, materialRef: 'TF-RUN-20-50F31C3B-001', quantity: 0.15, unit: 'KG' }] },
    recipeWip: { initialKg: 0.15, expectedRemainingKg: 0, qrRef: `TEST_ONLY-${FIXTURE_ID}-LAMINADO-MATERIAL-QR` },
    outputs: [
      { testOnly: true, virgin: true, qrRef: 'TFQA-R20-OUTPUT-A', metersOut: 60, weightKg: 12.09, measurementSource: 'TEST_ONLY_SYNTHETIC' },
      { testOnly: true, virgin: true, qrRef: 'TFQA-R20-OUTPUT-B', metersOut: 40, weightKg: 8.06, measurementSource: 'TEST_ONLY_SYNTHETIC' },
    ] },
};
const binding = { persisted: true, readSource: 'APPLICATION_READBACK', rollId: 101, specificationId: 202, laminadoAreaId: 9 };
const specificationReadback = { id: 202, code: `${NAMESPACE}-SPEC-LAM-1N`, is_active: true,
  loom_roll_requirements: { max_outputs_per_input: 2 } };
const outputQrReadbacks = [
  { qr_code: 'TFQA-R20-OUTPUT-A', is_active: true, entity_id: null, entity_type: null, assigned_area_id: 9, status: 'UNASSIGNED' },
  { qr_code: 'TFQA-R20-OUTPUT-B', is_active: true, entity_id: null, entity_type: null, assigned_area_id: 9, status: 'UNASSIGNED' },
];

test('RUN20 accepts only the active sealed 1:N spec and distinct virgin output QR readbacks', () => {
  assert.deepEqual(run20.assertRun20VisibleContract({ plan, binding, specificationReadback, outputQrReadbacks }), {
    outputCount: 2, maxOutputs: 2, inputMeters: 100, outputMeters: 100, inputWeightKg: 20,
    recipeInputKg: 0.15, coatingKg: 0.15, totalInputWeightKg: 20.15, outputWeightKg: 20.15,
    initialRecipeWipKg: 0.15, expectedRecipeWipAfterKg: 0,
  });
  assert.throws(() => run20.assertRun20VisibleContract({ plan,
    binding: { ...binding, specificationId: 203 }, specificationReadback, outputQrReadbacks }), { code: 'RUN20_VISIBLE_FIXTURE_INVALID' });
  assert.throws(() => run20.assertRun20VisibleContract({ plan, binding, specificationReadback,
    outputQrReadbacks: [outputQrReadbacks[0], { ...outputQrReadbacks[1], entity_id: 99 }] }), { code: 'RUN20_OUTPUT_QR_INVALID' });
});

test('RUN20 rejects any meter or weight imbalance in synthetic outputs', () => {
  const altered = { ...plan, fixtureValues: { ...plan.fixtureValues, outputs: [
    plan.fixtureValues.outputs[0], { ...plan.fixtureValues.outputs[1], metersOut: 39.5 },
  ] } };
  assert.throws(() => run20.assertRun20VisibleContract({ plan: altered, binding, specificationReadback, outputQrReadbacks }),
    { code: 'RUN20_MEASUREMENT_BALANCE_INVALID' });
  const missingRecipe = { ...plan, fixtureValues: { ...plan.fixtureValues,
    recipeWip: { ...plan.fixtureValues.recipeWip, initialKg: 0.1 } } };
  assert.throws(() => run20.assertRun20VisibleContract({ plan: missingRecipe, binding, specificationReadback, outputQrReadbacks }),
    { code: 'RUN20_MEASUREMENT_BALANCE_INVALID' });
});

test('RUN20 submit adapter performs only the visible button click for its first action and single retry', async () => {
  const operation = run20.createRun20SubmitUiOperation();
  const clicked = [];
  const button = { waitFor: async ({ state }) => { assert.equal(state, 'visible'); }, isEnabled: async () => true,
    click: async () => { clicked.push('click'); } };
  const ui = { getByRole: (role, options) => { assert.equal(role, 'button'); assert.match(String(options.name), /Confirmar Transformación/); return button; } };
  await operation({ ui, attempt: 1 });
  await operation({ ui, attempt: 2 });
  assert.deepEqual(clicked, ['click', 'click']);
  await assert.rejects(() => operation({ ui, attempt: 3 }), { code: 'RUN20_RETRY_COUNT_INVALID' });
});

