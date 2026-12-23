'use strict';
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { check, norm } = require('./run01-drain.v5.cjs');
const { assertClosureScope } = require('./run01-closure.v5.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { readRun01Catalog } = require('./run01-catalog-binding.cjs');
const LOCAL = process.env.LOCALAPPDATA || '', STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001', UI = 'http://127.0.0.1:5174';
test('RUN-01 close only the isolated extrusion activity and release custody', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_CLOSURE_VISIBLE !== '1', 'Explicit closure opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01', 'exclusive review required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL), chain = readRun01Catalog({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  const s = chain.document.scenario;
  const entries = h.protectedRead(path.join(STORE, 'run01-drain.v5.' + s.executionKey + '.journal.jsonl'), STORE, 'RUN-01 drain journal')
    .trim().split(/\r?\n/).map(JSON.parse);
  const drain = entries.at(-1);
  check(entries[0].chainSha256 === chain.fileSha256 && drain.event === 'DRAIN_VERIFIED' && drain.guards === 60 &&
    drain.rackIds?.length === 6 && drain.goodKg === 499.5 && drain.scrapKg === 0.5, 'verified drain required');
  const release = h.acquireWriteLock(), context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage(), health = await page.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(page, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const me = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    const session = await h.apiGet(page, '/api/extrusion/shifts/session/active');
    check(session?.status === 'ABIERTO' && Number(session.supervisor_id || session.supervisor?.id) === me.userId, 'live owner mismatch');
    const params = new URLSearchParams({ shift_date: session.shift_date, shift_code: session.shift_code, shift_session_id: String(session.id) });
    const activity = await h.apiGet(page, '/api/extrusion/shifts/activity?' + params);
    const logs = await h.apiGet(page, '/api/extrusion/scrap-logs?' + new URLSearchParams({
      extruder_id: String(s.extruderId), shift_date: session.shift_date, shift_code: session.shift_code, limit: '200' }));
    const log = assertClosureScope(activity, logs, session, drain, s.extruderId);
    const racks = h.records(await h.apiGet(page, '/api/extrusion/racks')).filter(r => drain.rackIds.includes(Number(r.id)));
    check(racks.length === 6 && racks.reduce((sum, r) => sum + Number(r.current_quantity), 0) === 555 &&
      racks.every(r => Number(r.custody_shift_session_id) === Number(session.id)), 'rack custody or balance mismatch');
    const first = racks.find(r => Number(r.id) === Number(drain.rackIds[0]));
    check(Number(first?.current_quantity) === 100 && Number(first?.current_pti_product_id) === Number(s.ptiProductId), 'first rack mismatch');
    const balance = await h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(drain.qr));
    check(Number(balance.good_output_kg) === 499.5 && Number(balance.total_scrap_kg) === 0.5 && Number(balance.remaining_mixture_kg) === 0, 'mass balance mismatch');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-closure.v5.' + s.executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', instanceId, chainSha256: chain.fileSha256, shiftSessionId: Number(session.id), guards: 60 });
    await page.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Registrar pesaje del rack ' + first.rack_code }).click();
    const dialog = page.getByRole('dialog', { name: /Pesar rack/ });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Peso bruto indicado por la báscula (kg)').fill('101');
    await dialog.getByLabel('Tara medida del rack vacío (kg)').fill('1');
    journal({ event: 'WEIGH_DISPATCH_ARMED', rackId: Number(first.id), gross: 101, tare: 1, provenance: 'TEST_ONLY_SYNTHETIC' });
    await h.performUiWrite(page, { method: 'PATCH', pathname: '/api/extrusion/racks/' + Number(first.id) + '/weigh',
      label: 'RUN-01 full rack weighing', validatePayload: p => check(Number(p?.gross_weight_kg) === 101 && Number(p?.rack_tare_weight_kg) === 1, 'weigh payload'),
      action: () => dialog.getByRole('button', { name: 'Guardar pesaje' }).click() });
    const weighed = h.records(await h.apiGet(page, '/api/extrusion/racks')).find(r => Number(r.id) === Number(first.id));
    check(weighed?.weighing_matches_balance === true && Number(weighed.weighed_material_net_weight_kg) === 90, 'weigh readback mismatch');
    journal({ event: 'WEIGH_VERIFIED', rackId: Number(first.id), netKg: 90 });
    await page.goto(UI + '/extrusion/scrap-control', { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Extrusora a conciliar').selectOption(String(s.extruderId));
    await page.getByLabel('Peso real de PTI (opcional)').fill('499.5');
    await page.getByPlaceholder('0.000').fill('0.5');
    await page.getByRole('button', { name: 'No hubo merma adicional' }).click();
    journal({ event: 'MACHINE_CLOSE_DISPATCH_ARMED', extruderId: Number(s.extruderId), logId: Number(log.id) });
    await h.performUiWrite(page, { pathname: '/api/extrusion/shifts/close', label: 'RUN-01 machine close',
      validatePayload: p => check(Number(p?.extruder_id) === Number(s.extruderId) && p.shift_date === session.shift_date &&
        p.shift_code === session.shift_code && Number(p.actual_pti_weight_kg) === 499.5 && p.grouped_weighings?.length === 1 &&
        p.grouped_weighings[0].category === log.category && norm(p.grouped_weighings[0].color) === norm(log.color) &&
        Number(p.grouped_weighings[0].actual_weight_kg) === 0.5, 'machine close payload'),
      action: () => page.getByRole('button', { name: 'Guardar pesajes y cerrar turno' }).click() });
    const reconciled = await h.apiGet(page, '/api/extrusion/scrap-logs?' + new URLSearchParams({
      extruder_id: String(s.extruderId), shift_date: session.shift_date, shift_code: session.shift_code, limit: '200' }));
    check(reconciled.length === 1 && Number(reconciled[0].id) === Number(log.id) && Number(reconciled[0].actual_weight_kg) === 0.5, 'scrap not reconciled');
    journal({ event: 'MACHINE_CLOSE_VERIFIED', logId: Number(log.id), actualScrapKg: 0.5 });
    // Re-read the whole shift immediately before the area-wide custody release.
    const fresh = await h.apiGet(page, '/api/extrusion/shifts/activity?' + params);
    const used = (fresh.used_extruders || []).filter(m => m.has_qualifying_activity);
    check(used.length === 1 && Number(used[0].id) === Number(s.extruderId) && used[0].mixtures?.length === 1 &&
      norm(used[0].mixtures[0].mixture_qr) === norm(drain.qr) && !Number(used[0].transitions || 0), 'shift changed before release');
    await page.goto(UI + '/extrusion/shifts', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Dejar turno listo para entrega' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Confirmar entrega del turno' });
    await expect(confirm).toBeVisible();
    journal({ event: 'SESSION_CLOSE_DISPATCH_ARMED', shiftSessionId: Number(session.id) });
    await h.performUiWrite(page, { pathname: '/api/extrusion/shifts/session/' + Number(session.id) + '/close',
      label: 'RUN-01 shift custody release', validatePayload: p => check(p && Object.keys(p).length === 0, 'session close payload'),
      action: () => confirm.getByRole('button', { name: 'Dejar turno listo para entrega' }).click() });
    const after = h.records(await h.apiGet(page, '/api/extrusion/racks')).filter(r => drain.rackIds.includes(Number(r.id)));
    check(after.length === 6 && after.every(r => r.custody_shift_session_id == null) &&
      after.reduce((n, r) => n + Number(r.current_quantity), 0) === 555, 'custody release not verified');
    await industrialGlobalSetup();
    journal({ event: 'CLOSURE_VERIFIED', shiftSessionId: Number(session.id), rackIds: drain.rackIds,
      rackQr: first.qr_code, rackId: Number(first.id), guards: 60 });
  } finally { await context.close(); release(); }
});
