'use strict';

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';

class Run20UiError extends Error {
  constructor(code, message) { super(message); this.name = 'Run20UiError'; this.code = code; }
}

function fail(code, message) { throw new Run20UiError(code, message); }

function assertRun20VisibleContract({ plan, binding, specificationReadback, outputQrReadbacks } = {}) {
  const fixture = plan?.fixtureValues;
  const outputs = fixture?.outputs;
  const requirements = specificationReadback?.loom_roll_requirements || {};
  const maximum = Number(requirements.max_outputs_per_input || 1);
  if (plan?.runId !== 'RUN-20' || plan?.status !== 'READY_FOR_TARGET_PREFLIGHT' ||
      fixture?.testOnly !== true || !String(plan.namespace || '').startsWith('TEST_ONLY:TF-RUN-20-') ||
      !binding?.persisted || binding?.readSource !== 'APPLICATION_READBACK' ||
      Number(binding.rollId) < 1 || Number(binding.specificationId) !== Number(specificationReadback?.id) ||
      !String(specificationReadback?.code || '').includes(plan.namespace) || specificationReadback?.is_active !== true ||
      maximum < 2 || !Array.isArray(outputs) || outputs.length !== 2 ||
      outputs.length > maximum || !Array.isArray(outputQrReadbacks) || outputQrReadbacks.length !== outputs.length) {
    fail('RUN20_VISIBLE_FIXTURE_INVALID', 'RUN20 visible UI requires a sealed TEST_ONLY plan, persisted application binding and active 1:N specification with capacity for two outputs.');
  }
  const qrSet = new Set();
  for (const [index, output] of outputs.entries()) {
    const qr = String(output?.qrRef || '').trim().toUpperCase();
    const readback = outputQrReadbacks[index];
    const observed = String(readback?.qr_code || readback?.code || '').trim().toUpperCase();
    if (!qr || qr !== observed || qrSet.has(qr) || output?.testOnly !== true || output?.virgin !== true ||
        readback?.is_active !== true || readback?.entity_id != null || readback?.entity_type != null ||
        Number(readback?.assigned_area_id) !== Number(binding.laminadoAreaId) ||
        !['GENERATED', 'UNASSIGNED', 'ASSIGNED', 'AVAILABLE'].includes(String(readback?.status || '').toUpperCase())) {
      fail('RUN20_OUTPUT_QR_INVALID', `RUN20 output QR ${index + 1} is not the exact distinct virgin TEST_ONLY label read back in Laminado.`);
    }
    qrSet.add(qr);
    if (!(Number(output.metersOut) > 0) || !(Number(output.weightKg) > 0) || output.measurementSource !== 'TEST_ONLY_SYNTHETIC') {
      fail('RUN20_OUTPUT_MEASUREMENT_INVALID', `RUN20 output ${index + 1} must carry explicit synthetic meters and kg from the approved fixture contract.`);
    }
  }
  const inputMeters = Number(fixture.sourceRoll?.meters);
  const inputWeight = Number(fixture.sourceRoll?.weightKg);
  const outputMeters = outputs.reduce((sum, row) => sum + Number(row.metersOut), 0) + Number(fixture.scrapMeters);
  const specificationFixture = fixture.specification || {};
  const recipeInputKg = (specificationFixture.materials || []).reduce((sum, material) =>
    sum + Number(material.quantity || 0) * outputMeters / Number(specificationFixture.standardOutputMeters || 0) *
      (1 + Number(specificationFixture.standardWastePercentage || 0) / 100), 0);
  const coatingKg = outputMeters * Number(fixture.sourceRoll?.widthCm || 0) / 100 *
    Number(specificationFixture.coatingGrammageGPerM2 || 0) / 1000;
  const outputWeight = outputs.reduce((sum, row) => sum + Number(row.weightKg), 0) + Number(fixture.scrapWeightKg || 0);
  const totalInputWeight = inputWeight + recipeInputKg;
  if (!(inputMeters > 0) || !(inputWeight > 0) || !Number.isFinite(recipeInputKg) || recipeInputKg <= 0 ||
      Math.abs(inputMeters - outputMeters) > 0.0005 ||
      Math.abs(recipeInputKg - coatingKg) > 0.0005 ||
      Math.abs(Number(fixture.recipeWip?.initialKg) - recipeInputKg) > 0.0005 ||
      Math.abs(Number(fixture.recipeWip?.expectedRemainingKg)) > 0.0005 ||
      !String(fixture.recipeWip?.qrRef || '').startsWith(`TEST_ONLY-${plan.fixtureId}-`) ||
      Math.abs(totalInputWeight - outputWeight) > 0.0005) {
    fail('RUN20_MEASUREMENT_BALANCE_INVALID', 'RUN20 synthetic roll plus recipe input, coating geometry, WIP and measured outputs do not reconcile.');
  }
  return Object.freeze({ outputCount: outputs.length, maxOutputs: maximum,
    inputMeters, outputMeters, inputWeightKg: inputWeight, recipeInputKg, coatingKg,
    totalInputWeightKg: totalInputWeight, outputWeightKg: outputWeight,
    initialRecipeWipKg: Number(fixture.recipeWip.initialKg), expectedRecipeWipAfterKg: Number(fixture.recipeWip.expectedRemainingKg) });
}

async function prepareRun20VisibleForm(page, { sourceQrCode, sourceQrVerified, specificationId, outputs, scrapMeters } = {}) {
  if (!page || new URL(page.url()).origin !== UI_ORIGIN || sourceQrVerified !== true ||
      !String(sourceQrCode || '').trim() || !Number.isInteger(Number(specificationId)) || Number(specificationId) < 1 ||
      !Array.isArray(outputs) || outputs.length !== 2 || !Number.isFinite(Number(scrapMeters)) || Number(scrapMeters) < 0) {
    fail('RUN20_VISIBLE_FORM_PREFLIGHT_INVALID', 'RUN20 form preparation needs verified source identity, exact spec ID and two approved output measurements on the authorized UI.');
  }
  await page.goto(`${UI_ORIGIN}/laminado/wip`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Escanear QR y Recibir Rollo' }).click();
  const qrInput = page.getByPlaceholder('Escanea o escribe el código (ej. 10-1-1-1200)...');
  await qrInput.fill(String(sourceQrCode));
  const verifyPromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.origin === API_ORIGIN && url.pathname === '/api/laminado/wip/verify-scan' &&
      response.request().method().toUpperCase() === 'POST';
  });
  await page.getByRole('button', { name: 'Verificar QR', exact: true }).click();
  const verifyResponse = await verifyPromise;
  if (verifyResponse.status() !== 200) fail('RUN20_SOURCE_SCAN_REJECTED', 'The visible Laminado source QR verification did not return success.');
  let requestBody;
  try { requestBody = JSON.parse(verifyResponse.request().postData() || '{}'); } catch { requestBody = null; }
  if (String(requestBody?.qr_code || '').toUpperCase() !== String(sourceQrCode).toUpperCase()) {
    fail('RUN20_SOURCE_SCAN_MISMATCH', 'The visible source scan request did not carry the exact pre-read TEST_ONLY roll QR.');
  }
  await page.locator('select').filter({ has: page.locator(`option[value="${Number(specificationId)}"]`) }).selectOption(String(Number(specificationId)));
  await page.getByRole('button', { name: 'Agregar rollo', exact: true }).click();
  for (const [index, output] of outputs.entries()) {
    await page.locator(`#output-qr-${index}`).fill(String(output.qrRef));
    await page.locator(`#output-meters-${index}`).fill(String(output.metersOut));
    await page.locator(`#output-weight-${index}`).fill(String(output.weightKg));
  }
  const scrap = page.getByText('Metros de merma:', { exact: true }).locator('..').locator('input');
  await scrap.fill(String(scrapMeters));
  const submit = page.getByRole('button', { name: /Confirmar Transformación y Asignar QR/ });
  if (!(await submit.isEnabled())) fail('RUN20_VISIBLE_FORM_DISABLED', 'The visible transformation action remains disabled after the exact fixture values were entered.');
  return Object.freeze({ verifiedSourceQrCode: String(sourceQrCode), specificationId: Number(specificationId), outputCount: outputs.length });
}

function createRun20SubmitUiOperation() {
  return async ({ ui, attempt }) => {
    if (attempt !== 1 && attempt !== 2) fail('RUN20_RETRY_COUNT_INVALID', 'RUN20 permits only its first visible commit and one same-form retry.');
    const button = ui.getByRole('button', { name: /Confirmar Transformación y Asignar QR/ });
    await button.waitFor({ state: 'visible' });
    if (!(await button.isEnabled())) fail('RUN20_RETRY_FORM_NOT_READY', 'The visible same-form commit button is not enabled for this attempt.');
    await button.click();
  };
}

module.exports = {
  API_ORIGIN, UI_ORIGIN, Run20UiError, assertRun20VisibleContract,
  prepareRun20VisibleForm, createRun20SubmitUiOperation,
};
