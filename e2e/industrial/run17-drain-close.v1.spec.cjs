'use strict';
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { readAndVerifyExtensionChainV3 } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { check, norm } = require('./run01-drain.v5.cjs');
const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');
const { sealedRun17Scenario } = require('./run17-sealed-scenario.v1.cjs');
const STORE = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const UI = 'http://127.0.0.1:5174';
const API = 'http://127.0.0.1:4001';

test('RUN-17 drains the synthetic batch and releases rack custody through the UI', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN17_DRAIN_VISIBLE !== '1', 'Explicit RUN-17 drain required.');
  check(process.env.TRACEFLOW_RUN17_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-17', 'exclusive reviewed lease');
  test.setTimeout(600000);
  h.assertProtectedStore();
  const instance = readIndustrialExpectedInstanceId();
  const chain = readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: instance });
  const scenario = sealedRun17Scenario(chain);
  check(/^[a-f0-9]{12}RUN17$/i.test(scenario.executionKey), 'execution key');
  const seal = JSON.parse(h.protectedRead(path.join(STORE, `run17-real-rack-binding.v1.${scenario.executionKey}.json`), STORE, 'RUN-17 binding'));
  const journalEvents = h.protectedRead(path.join(STORE, `run17-preparation.v1.${scenario.executionKey}.journal.jsonl`), STORE, 'RUN-17 preparation')
    .trim().split(/\r?\n/).map(JSON.parse);
  check(seal.instance === instance && seal.chainSha256 === chain.fileSha256 && seal.testOnly === true &&
    journalEvents.some(e => e.event === 'REAL_RACK_BINDING_WRITTEN' && Number(e.rackId) === Number(seal.rackId)),
    'sealed initial rack required');
  const release = h.acquireWriteLock();
  const context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    const health = await page.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instance);
    await h.loginVisible(page, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const actor = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    const [session, queues, racks] = await Promise.all([
      h.apiGet(page, '/api/extrusion/shifts/session/active'), h.apiGet(page, '/api/extrusion/queue'), h.apiGet(page, '/api/extrusion/racks'),
    ]);
    const machine = sealedRun06Machines(chain).sourceExtruderId;
    const group = h.records(queues).find(g => Number(g.machine?.id) === Number(machine));
    const rack = h.records(racks).find(r => Number(r.id) === Number(seal.rackId));
    check(session?.status === 'ABIERTO' && !session.is_expired && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === actor.userId && Number(session.id) === seal.shiftSessionId &&
      actor.userId === seal.supervisorUserId, 'owned open shift');
    check(Number(group?.active?.container_remaining_quantity_kg) === 450 && !(group.waiting || []).length &&
      !(group.paused || []).length && rack?.qr_code === seal.rackQrCode &&
      Number(rack.current_pti_product_id) === Number(scenario.scannedPtiProductId) &&
      Number(rack.current_quantity) === 100 && Number(rack.max_capacity) === 1000 &&
      Number(rack.custody_shift_session_id) === Number(session.id), 'exact 450 kg remainder and owned rack');
    const qr = group.active.consumption_order_qr_id;
    const balance = await h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(qr));
    check(Number(balance.good_output_kg) === 50 && Number(balance.remaining_mixture_kg) === 450 &&
      Number(balance.total_scrap_kg) === 0, 'initial mass balance');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, `run17-drain-close.v1.${scenario.executionKey}.journal.jsonl`),
      { event: 'PREFLIGHT_VERIFIED', instance, chainSha256: chain.fileSha256, rackId: rack.id, shiftSessionId: session.id, guards: 60 });
    await page.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button').filter({ hasText: qr }).first().click();
    await page.getByRole('tab', { name: /Racks en piso/i }).click();
    const card = page.locator('div.bg-card').filter({ hasText: rack.rack_code })
      .filter({ has: page.getByRole('button', { name: 'Usar este Rack' }) });
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Usar este Rack' }).click();
    await page.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await page.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill('900');
    await page.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
    await page.getByLabel('Merma / Scrap Operativo Estimado (Kg)').fill('0');
    await page.getByPlaceholder('Ej. natural, azul, negro').fill('AZUL');
    await page.getByPlaceholder('Observaciones de empaque, lote o turno...').fill(`[${scenario.fixtureNamespace}] TEST_ONLY drain 900 pieces`);
    journal({ event: 'DRAIN_DISPATCH_ARMED', rackId: rack.id, pieces: 900, netKg: 450 });
    await h.performUiWrite(page, { pathname: '/api/extrusion/rack/scan', label: 'RUN-17 drain',
      validatePayload: p => check(Number(p?.pti_material_id) === Number(scenario.scannedPtiProductId) &&
        Number(p.extruder_id) === Number(machine) && Number(p.quantity) === 900 &&
        Number(p.estimated_scrap_weight_kg || 0) === 0 && norm(p.rack_qr) === norm(rack.qr_code) &&
        String(p.notes || '').includes(scenario.fixtureNamespace), 'drain payload'),
      action: () => page.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click() });
    const finalBalance = await h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(qr));
    const readRack = async () => h.records(await h.apiGet(page, '/api/extrusion/racks')).find(r => Number(r.id) === Number(rack.id));
    const filled = await readRack();
    check(Number(finalBalance.good_output_kg) === 500 && Number(finalBalance.total_scrap_kg) === 0 &&
      Number(finalBalance.remaining_mixture_kg) === 0 && Number(filled?.current_quantity) === 1000 &&
      Number(filled.custody_shift_session_id) === Number(session.id), 'drain mass and custody');
    journal({ event: 'DRAIN_VERIFIED', rackId: rack.id, qr, goodKg: 500, scrapKg: 0, remainingKg: 0 });
    await page.getByRole('tab', { name: /Racks en piso/i }).click();
    await page.getByRole('button', { name: 'Registrar pesaje del rack ' + rack.rack_code }).click();
    const dialog = page.getByRole('dialog', { name: /Pesar rack/ });
    await expect(dialog).toBeVisible();
    // 500 kg material + 1000 × 0.05 kg spool tare + 1 kg rack tare.
    await dialog.getByLabel('Peso bruto indicado por la báscula (kg)').fill('551');
    await dialog.getByLabel('Tara medida del rack vacío (kg)').fill('1');
    journal({ event: 'WEIGH_DISPATCH_ARMED', rackId: rack.id, grossKg: 551, tareKg: 1, provenance: 'TEST_ONLY_SYNTHETIC' });
    await h.performUiWrite(page, { method: 'PATCH', pathname: '/api/extrusion/racks/' + Number(rack.id) + '/weigh', label: 'RUN-17 weigh',
      validatePayload: p => check(Number(p?.gross_weight_kg) === 551 && Number(p.rack_tare_weight_kg) === 1, 'weigh payload'),
      action: () => dialog.getByRole('button', { name: 'Guardar pesaje' }).click() });
    const weighed = await readRack();
    check(weighed?.weighing_matches_balance === true && Number(weighed.weighed_material_net_weight_kg) === 500, 'weigh readback');
    journal({ event: 'WEIGH_VERIFIED', rackId: rack.id, netKg: 500 });
    const params = new URLSearchParams({ shift_date: session.shift_date, shift_code: session.shift_code, shift_session_id: String(session.id) });
    const activity = await h.apiGet(page, '/api/extrusion/shifts/activity?' + params);
    const used = (activity.used_extruders || []).filter(m => m.has_qualifying_activity);
    const logs = await h.apiGet(page, '/api/extrusion/scrap-logs?' + new URLSearchParams({
      extruder_id: String(machine), shift_date: session.shift_date, shift_code: session.shift_code, limit: '200' }));
    check(used.length === 1 && Number(used[0].id) === Number(machine) && used[0].mixtures?.length === 1 &&
      norm(used[0].mixtures[0].mixture_qr) === norm(qr) && !Number(used[0].transitions || 0) &&
      !(used[0].mixture_transfers || []).length && Array.isArray(logs) && logs.length === 0,
      'only isolated run activity with no scrap may be closed');
    await page.goto(UI + '/extrusion/scrap-control', { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Extrusora a conciliar').selectOption(String(machine));
    await page.getByLabel('Peso real de PTI (opcional)').fill('500');
    await page.getByRole('button', { name: 'No hubo merma adicional' }).click();
    journal({ event: 'MACHINE_CLOSE_DISPATCH_ARMED', machine, actualPtiKg: 500, scrapKg: 0 });
    await h.performUiWrite(page, { pathname: '/api/extrusion/shifts/close', label: 'RUN-17 machine close',
      validatePayload: p => check(Number(p?.extruder_id) === Number(machine) && p.shift_date === session.shift_date &&
        p.shift_code === session.shift_code && Number(p.actual_pti_weight_kg) === 500 &&
        Number(p.actual_scrap_weight_kg) === 0 && !p.grouped_weighings?.length, 'machine close payload'),
      action: () => page.getByRole('button', { name: 'Guardar pesajes y cerrar turno' }).click() });
    journal({ event: 'MACHINE_CLOSE_RESPONSE_VERIFIED', machine });
    const fresh = await h.apiGet(page, '/api/extrusion/shifts/activity?' + params);
    const stillUsed = (fresh.used_extruders || []).filter(m => m.has_qualifying_activity);
    check(stillUsed.length === 1 && Number(stillUsed[0].id) === Number(machine) && stillUsed[0].mixtures?.length === 1 &&
      norm(stillUsed[0].mixtures[0].mixture_qr) === norm(qr), 'shift scope changed before custody release');
    await page.goto(UI + '/extrusion/shifts', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Dejar turno listo para entrega' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Confirmar entrega del turno' });
    await expect(confirm).toBeVisible();
    journal({ event: 'SESSION_CLOSE_DISPATCH_ARMED', shiftSessionId: session.id });
    await h.performUiWrite(page, { pathname: '/api/extrusion/shifts/session/' + Number(session.id) + '/close',
      label: 'RUN-17 custody release', validatePayload: p => check(p && Object.keys(p).length === 0, 'session close payload'),
      action: () => confirm.getByRole('button', { name: 'Dejar turno listo para entrega' }).click() });
    const released = await readRack();
    check(released?.custody_shift_session_id == null && Number(released.current_quantity) === 1000 &&
      Number(released.current_pti_product_id) === Number(scenario.scannedPtiProductId), 'custody release readback');
    await industrialGlobalSetup();
    journal({ event: 'CLOSURE_VERIFIED', rackId: rack.id, qr: rack.qr_code, shiftSessionId: session.id, guards: 60 });
  } finally { await context.close(); release(); }
});
