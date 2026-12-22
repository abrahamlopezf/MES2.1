'use strict';
// Stage 2 only. A verified ingress is a prerequisite for loom work and is
// never considered a complete RUN-01. No retries are made after dispatch.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');
const { readRun01Catalog } = require('./run01-catalog-binding.cjs');
const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001', UI = 'http://127.0.0.1:5174';
const norm = value => String(value || '').trim().toUpperCase();
function check(ok, message) {
  if (!ok) throw Object.assign(new Error('RUN-01 ingress refused: ' + message), { code: 'RUN01_INGRESS_REFUSED' });
}
function assertPrepJournal(file, scenario, chain) {
  const rows = h.protectedRead(file, STORE, 'RUN-01 preparation journal').trim().split(/\r?\n/).map(JSON.parse);
  const first = rows[0], last = rows[rows.length - 1];
  check(first.event === 'PREFLIGHT_VERIFIED' && first.namespace === scenario.namespace && first.chainSha256 === chain.fileSha256 &&
    last.event === 'PREPARATION_READBACK_VERIFIED' && Number(last.queueId) > 0 && last.qr &&
    Number(last.shiftSessionId) > 0 && last.guards === 60, 'complete exact preparation journal required');
  return last;
}
async function createRack(page, qrCode, journal) {
  await page.getByRole('button', { name: 'Crear rack con QR', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Escanear QR virgen para el rack' }).click();
  await h.fillManualScanner(page, qrCode);
  await expect(dialog.getByText(qrCode, { exact: true })).toBeVisible();
  await dialog.locator('#new-rack-capacity').fill('100');
  journal({ event: 'RACK_DISPATCH_ARMED', qrCode, capacity: 100 });
  await h.performUiWrite(page, { pathname: '/api/extrusion/racks', label: 'RUN-01 rack',
    validatePayload: p => check(norm(p?.virgin_qr_code) === norm(qrCode) && Number(p?.max_capacity) === 100, 'rack request mismatch'),
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click() });
  const matches = h.records(await h.apiGet(page, '/api/extrusion/racks')).filter(r => norm(r.qr_code) === norm(qrCode));
  check(matches.length === 1 && Number(matches[0].max_capacity) === 100 && Number(matches[0].current_quantity) === 0, 'rack readback mismatch');
  journal({ event: 'RACK_VERIFIED', rackId: Number(matches[0].id), qrCode });
  return matches[0];
}
test('RUN-01 ingress one rack with explicit synthetic scale measurement', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_INGRESS_VISIBLE !== '1', 'Explicit ingress opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01',
    'review and exclusive lease required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL);
  const chain = readRun01Catalog({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  const s = chain.document.scenario, measurement = s.measurements.rackIngress;
  const prep = assertPrepJournal(path.join(STORE, 'run01-preparation.v5.' + s.executionKey + '.journal.jsonl'), s, chain);
  check(measurement.physicalEvidence === false && measurement.provenance === 'TEST_ONLY_SYNTHETIC' &&
    Number(measurement.quantitySpools) === 8 && Number(measurement.ptiNetMaterialTotalKg) === 7.2 &&
    Number(measurement.rackGrossWeightKg) - Number(measurement.rackTareWeightKg) === 8, 'invalid sealed measurement');
  const release = h.acquireWriteLock(), contexts = [];
  try {
    await industrialGlobalSetup();
    const make = async () => { const c = await browser.newContext(); contexts.push(c); return c.newPage(); };
    const admin = await make(), processPage = await make();
    const health = await processPage.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const me = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    const [session, groups, racks] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/shifts/session/active'), h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(processPage, '/api/extrusion/racks'),
    ]);
    const group = h.records(groups).find(g => Number(g.machine?.id) === Number(s.extruderId));
    check(session?.status === 'ABIERTO' && session.is_expired !== true && !session.handoff_ready_at &&
      Number(session.id) === Number(prep.shiftSessionId) && Number(session.supervisor_id || session.supervisor?.id) === me.userId &&
      Number(group?.active?.id) === Number(prep.queueId) && norm(group.active.consumption_order_qr_id) === norm(prep.qr) &&
      Number(group.active.formula_id) === Number(s.formulaId) && Number(group.active.container_remaining_quantity_kg) === 500 &&
      !(group.waiting || []).length && !(group.paused || []).length, 'owned untouched active queue required');
    // No other rack may be an automatic allocation candidate.
    check(h.records(racks).every(r => r.custody_shift_session_id != null &&
      Number(r.custody_shift_session_id) !== Number(session.id) || Number(r.current_quantity) >= Number(r.max_capacity || 100) ||
      (Number(r.current_quantity) > 0 && Number(r.current_pti_product_id) !== Number(s.ptiProductId))),
      'a non-fixture rack could receive the ingress');
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-ingress.v5.' + s.executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', instanceId, chainSha256: chain.fileSha256, queueId: Number(prep.queueId), guards: 60 });
    const batch = await h.createQrBatchThroughApi(admin, { area: 'EXTRUSION', quantity: 1, namespace: s.namespace,
      label: 'initial rack', journal, qrReadPage: processPage, runId: 'RUN-01' });
    await processPage.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await processPage.getByRole('button').filter({ hasText: prep.qr }).first().click();
    await expect(processPage.getByText(s.ptiCode, { exact: false })).toBeVisible();
    const rack = await createRack(processPage, batch.tokens[0].code, journal);
    assertIsolatedRackAllocation({ racks: h.records(await h.apiGet(processPage, '/api/extrusion/racks')),
      fixtureRackIds: [rack.id], ptiProductId: s.ptiProductId, shiftSessionId: session.id });
    await processPage.getByRole('button', { name: 'Peso parcial (kg)' }).click();
    await processPage.locator('input[placeholder="0.0"]').fill(String(measurement.ptiNetMaterialTotalKg));
    await processPage.getByPlaceholder('Observaciones de empaque, lote o turno...').fill('TEST_ONLY ' + s.namespace + ' synthetic scale');
    journal({ event: 'INGRESS_DISPATCH_ARMED', queueId: Number(prep.queueId), rackId: Number(rack.id),
      pieces: 8, netKg: 7.2, syntheticGrossKg: 9, syntheticRackTareKg: 1 });
    const result = await h.performUiWrite(processPage, { pathname: '/api/extrusion/rack/scan', label: 'RUN-01 initial ingress',
      validatePayload: p => check(Number(p?.pti_material_id) === Number(s.ptiProductId) &&
        Number(p?.extruder_id) === Number(s.extruderId) && Number(p?.weight_kg) === 7.2 &&
        String(p?.notes || '').includes(s.namespace), 'ingress request mismatch'),
      action: () => processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click() });
    const balance = await h.apiGet(processPage, '/api/extrusion/mass-balance/' + encodeURIComponent(prep.qr));
    const liveRacks = h.records(await h.apiGet(processPage, '/api/extrusion/racks'));
    const actual = liveRacks.find(r => Number(r.id) === Number(rack.id));
    check(Number(actual?.current_quantity) === 8 && Number(actual?.current_pti_product_id) === Number(s.ptiProductId) &&
      Number(balance.good_output_kg) === 7.2 && Number(balance.total_scrap_kg) === 0 &&
      Number(balance.remaining_mixture_kg) === 492.8, 'persisted initial mass or rack differs');
    await industrialGlobalSetup();
    journal({ event: 'INGRESS_READBACK_VERIFIED', rackId: Number(rack.id), rackQr: batch.tokens[0].code,
      queueId: Number(prep.queueId), guards: 60, remainingKg: Number(balance.remaining_mixture_kg) });
  } finally { for (const c of contexts) await c.close(); release(); }
});
module.exports = { assertPrepJournal };
