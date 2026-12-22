'use strict';
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { check, norm, assertDrainAllocation } = require('./run01-drain.v5.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { readRun01Catalog } = require('./run01-catalog-binding.cjs');
const LOCAL = process.env.LOCALAPPDATA || '', STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001', UI = 'http://127.0.0.1:5174';
async function createRack(page, qr, journal) {
  await page.getByRole('button', { name: 'Crear rack con QR', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Escanear QR virgen para el rack' }).click();
  await h.fillManualScanner(page, qr);
  await dialog.locator('#new-rack-capacity').fill('100');
  journal({ event: 'RACK_DISPATCH_ARMED', qr });
  await h.performUiWrite(page, { pathname: '/api/extrusion/racks', label: 'RUN-01 drain rack',
    validatePayload: p => check(norm(p?.virgin_qr_code) === norm(qr) && Number(p?.max_capacity) === 100, 'rack payload'),
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click() });
  const found = h.records(await h.apiGet(page, '/api/extrusion/racks')).filter(r => norm(r.qr_code) === norm(qr));
  check(found.length === 1 && Number(found[0].current_quantity) === 0 && Number(found[0].max_capacity) === 100, 'rack readback');
  journal({ event: 'RACK_VERIFIED', id: Number(found[0].id), qr, code: found[0].rack_code });
  return found[0];
}
async function weigh(page, rack, gross, tare, journal) {
  await page.getByRole('tab', { name: /Racks en piso/i }).click();
  await page.getByRole('button', { name: 'Registrar pesaje del rack ' + rack.rack_code }).click();
  const dialog = page.getByRole('dialog', { name: /Pesar rack/ });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Peso bruto indicado por la báscula (kg)').fill(String(gross));
  await dialog.getByLabel('Tara medida del rack vacío (kg)').fill(String(tare));
  journal({ event: 'WEIGH_DISPATCH_ARMED', rackId: Number(rack.id), gross, tare, provenance: 'TEST_ONLY_SYNTHETIC' });
  await h.performUiWrite(page, { method: 'PATCH', pathname: '/api/extrusion/racks/' + Number(rack.id) + '/weigh',
    label: 'RUN-01 rack weighing', validatePayload: p => check(Number(p?.gross_weight_kg) === gross &&
      Number(p?.rack_tare_weight_kg) === tare, 'weigh payload'),
    action: () => dialog.getByRole('button', { name: 'Guardar pesaje' }).click() });
  const actual = h.records(await h.apiGet(page, '/api/extrusion/racks')).find(r => Number(r.id) === Number(rack.id));
  check(actual?.weighing_matches_balance === true && Number(actual.weighed_gross_weight_kg) === gross &&
    Number(actual.weighed_material_net_weight_kg) === Number((gross - tare - Number(actual.current_quantity) * 0.1).toFixed(3)),
    'weigh readback mismatch');
  journal({ event: 'WEIGH_VERIFIED', rackId: Number(rack.id), gross, tare });
}
test('RUN-01 drain the remaining 492.8 kg across six isolated racks', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_DRAIN_VISIBLE !== '1', 'Explicit drain opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01', 'exclusive review required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL), chain = readRun01Catalog({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  const s = chain.document.scenario;
  const readJournal = name => h.protectedRead(path.join(STORE, name + '.v5.' + s.executionKey + '.journal.jsonl'), STORE, name)
    .trim().split(/\r?\n/).map(JSON.parse);
  const ingress = readJournal('run01-ingress').at(-1);
  check(ingress.event === 'INGRESS_READBACK_VERIFIED' && Number(ingress.rackId) > 0 && Number(ingress.queueId) > 0, 'verified initial ingress required');
  const release = h.acquireWriteLock(), context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    const health = await page.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(page, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const me = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    const [session, groups, racks] = await Promise.all([h.apiGet(page, '/api/extrusion/shifts/session/active'),
      h.apiGet(page, '/api/extrusion/queue'), h.apiGet(page, '/api/extrusion/racks')]);
    const group = h.records(groups).find(g => Number(g.machine?.id) === Number(s.extruderId));
    check(session?.status === 'ABIERTO' && Number(session.supervisor_id || session.supervisor?.id) === me.userId &&
      Number(group?.active?.id) === Number(ingress.queueId) && Number(group.active.container_remaining_quantity_kg) === 492.8 &&
      !(group.waiting || []).length && !(group.paused || []).length, 'exact owned active queue with 492.8 kg required');
    const initial = h.records(racks).find(r => Number(r.id) === Number(ingress.rackId));
    check(initial && Number(initial.current_quantity) === 8 && Number(initial.current_pti_product_id) === Number(s.ptiProductId) &&
      Number(initial.custody_shift_session_id) === Number(session.id), 'initial rack mismatch');
    // Reject all other available racks before creating any new fixtures.
    const others = h.records(racks).filter(r => Number(r.id) !== Number(initial.id));
    check(others.every(r => r.custody_shift_session_id != null && Number(r.custody_shift_session_id) !== Number(session.id) ||
      Number(r.current_quantity || 0) >= Number(r.max_capacity || 100) ||
      Number(r.current_quantity || 0) > 0 && Number(r.current_pti_product_id) !== Number(s.ptiProductId)), 'another rack may receive allocation');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-drain.v5.' + s.executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', instanceId, chainSha256: chain.fileSha256, queueId: Number(ingress.queueId), guards: 60 });
    await page.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await weigh(page, initial, 9, 1, journal);
    const adminContext = await browser.newContext();
    let batch;
    try {
      const admin = await adminContext.newPage();
      await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
      batch = await h.createQrBatchThroughApi(admin, { area: 'EXTRUSION', quantity: 5, namespace: s.namespace,
        label: 'drain racks', journal, qrReadPage: page, runId: 'RUN-01' });
    } finally { await adminContext.close(); }
    const fixtures = [initial];
    for (const token of batch.tokens) fixtures.push(await createRack(page, token.code, journal));
    await page.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button').filter({ hasText: group.active.consumption_order_qr_id }).first().click();
    await page.getByRole('tab', { name: /Racks en piso/i }).click();
    const card = page.locator('div.bg-card').filter({ hasText: initial.rack_code }).filter({
      has: page.getByRole('button', { name: 'Usar este Rack' }),
    });
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Usar este Rack' }).click();
    assertDrainAllocation(h.records(await h.apiGet(page, '/api/extrusion/racks')), fixtures.map(r => r.id),
      s.ptiProductId, session.id, initial.id);
    await page.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await page.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill('547');
    await page.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
    await page.getByLabel('Merma / Scrap Operativo Estimado (Kg)').fill('0.5');
    await page.getByLabel('Motivo de Merma').selectOption(s.measurements.drain.scrapReason);
    await page.getByPlaceholder('Ej. natural, azul, negro').fill('AZUL');
    await page.getByPlaceholder('Observaciones de empaque, lote o turno...').fill('TEST_ONLY ' + s.namespace + ' synthetic drain');
    journal({ event: 'DRAIN_DISPATCH_ARMED', queueId: Number(ingress.queueId), pieces: 547, netKg: 492.3, scrapKg: 0.5 });
    await h.performUiWrite(page, { pathname: '/api/extrusion/rack/scan', label: 'RUN-01 drain',
      validatePayload: p => check(Number(p?.pti_material_id) === Number(s.ptiProductId) && Number(p?.extruder_id) === Number(s.extruderId) &&
        Number(p?.quantity) === 547 && Number(p?.estimated_scrap_weight_kg) === 0.5 &&
        norm(p?.rack_qr) === norm(initial.qr_code) && String(p?.notes || '').includes(s.namespace), 'drain request mismatch'),
      action: () => page.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click() });
    const balance = await h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(group.active.consumption_order_qr_id));
    check(Number(balance.good_output_kg) === 499.5 && Number(balance.total_scrap_kg) === 0.5 &&
      Number(balance.remaining_mixture_kg) === 0, 'mass balance mismatch');
    const actual = h.records(await h.apiGet(page, '/api/extrusion/racks')).filter(r => fixtures.some(f => Number(f.id) === Number(r.id)));
    check(actual.length === 6 && actual.reduce((n, r) => n + Number(r.current_quantity), 0) === 555, 'rack quantities mismatch');
    await industrialGlobalSetup();
    journal({ event: 'DRAIN_VERIFIED', queueId: Number(ingress.queueId), qr: group.active.consumption_order_qr_id,
      rackIds: fixtures.map(r => Number(r.id)), guards: 60, goodKg: 499.5, scrapKg: 0.5, remainingKg: 0 });
  } finally { await context.close(); release(); }
});
