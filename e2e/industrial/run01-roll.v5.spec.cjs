'use strict';
const { test, expect } = require('@playwright/test');
const { h, check, norm, path, STORE, UI, chainContext, readJournal, loginGlobal, assertNotificationRecipients,
  assertLoaded, selectLoom, industrialGlobalSetup } = require('./run01-loom.v5.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-api.v1.cjs');
function gate() {
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01', 'exclusive review required');
}
function journalFor(name, s, chain, instanceId) {
  return h.createProtectedJournal(path.join(STORE, name + '.v5.' + s.executionKey + '.journal.jsonl'),
    { event: 'PREFLIGHT_VERIFIED', chainSha256: chain.fileSha256, instanceId, guards: 60 });
}
async function notificationScope(page) {
  const users = h.records(await h.apiGet(page, '/api/users'));
  check(users.length > 0, 'complete administrative user listing required');
  const allowed = {};
  for (const role of ['SUPERVISOR_LAMINADO', 'ADMIN_LAMINADO']) {
    if (users.some(u => u.is_active && norm(u.role?.code) === role)) allowed[role] = h.loadActor(role, 'LAMINADO').username;
  }
  return assertNotificationRecipients(users, allowed);
}
test('RUN-01 prepare the dedicated virgin roll QR', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_ROLL_VISIBLE !== '1', 'Explicit roll opt-in required.');
  gate();
  const { instanceId, chain, s } = chainContext();
  readJournal('run01-loom-start', s, chain, 'LOOM_START_VERIFIED');
  const release = h.acquireWriteLock(), contexts = [];
  try {
    await industrialGlobalSetup();
    const make = async () => { const c = await browser.newContext(); contexts.push(c); return c.newPage(); };
    const global = await make(), processPage = await make(), listing = await make();
    await loginGlobal(global, instanceId);
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(listing, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await notificationScope(global);
    const journal = journalFor('run01-roll-qr', s, chain, instanceId);
    const batch = await createIndustrialQrBatch({ warehousePage: global, processPage, qrListingPage: listing,
      area: 'TELARES', quantity: 1, namespace: s.namespace, runId: 'RUN-01', label: 'roll output', journal });
    await industrialGlobalSetup();
    journal({ event: 'ROLL_QR_VERIFIED', qr: batch.tokens[0].code, batchId: Number(batch.batch.id), guards: 60 });
  } finally { for (const c of contexts) await c.close(); release(); }
});
test('RUN-01 register the roll with exact FIFO and genealogy', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_ROLL_VISIBLE !== '1', 'Explicit roll opt-in required.');
  gate();
  const { instanceId, chain, s } = chainContext(), started = readJournal('run01-loom-start', s, chain, 'LOOM_START_VERIFIED');
  const qr = readJournal('run01-roll-qr', s, chain, 'ROLL_QR_VERIFIED').qr;
  const release = h.acquireWriteLock(), context = await browser.newContext(), listingContext = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    await loginGlobal(page, instanceId);
    const recipients = await notificationScope(page);
    const loom = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    assertLoaded(loom, s);
    check((loom.runs || []).length === 1 && Number(loom.runs[0].id) === Number(started.runId) &&
      Number(loom.runs[0].rolls_produced_count) === 0, 'exact active run required');
    const operators = h.records(await h.apiGet(page, '/api/telares/operators'));
    const opActor = h.loadActor('OPERADOR_TELARES', 'TELARES'), supActor = h.loadActor('SUPERVISOR_TELARES', 'TELARES');
    const operator = operators.find(o => o.is_active && o.username === opActor.username && o.role_code === 'OPERADOR_TELARES');
    const supervisor = operators.find(o => o.is_active && o.username === supActor.username && o.role_code === 'SUPERVISOR_TELARES');
    check(operator && supervisor && Number(operator.id) !== Number(supervisor.id), 'distinct sealed Telares personnel required');
    const listing = await listingContext.newPage();
    await h.loginVisible(listing, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    const available = await h.apiGet(listing, '/api/qr/identity-requests/available-codes?limit=500');
    check(h.records(available).some(t => norm(t.qr_code) === norm(qr)), 'virgin QR not present in available listing');
    const journal = journalFor('run01-roll', s, chain, instanceId);
    await selectLoom(page, s);
    await page.locator('#stage-tab-OUTPUT').click();
    await page.getByPlaceholder('Escanea o captura el QR virgen de Telares').fill(qr);
    await page.getByPlaceholder('Ej. 500').fill('100');
    await page.getByPlaceholder('Ej. 35.0').fill('6.5');
    await page.getByPlaceholder('Ej. Bobina cambiada sin paros, tela inspeccionada...').fill('TEST_ONLY ' + s.namespace);
    await page.getByLabel('Supervisor responsable del turno').selectOption(String(supervisor.id));
    const operatorSelect = page.getByText('Operador de Tejido:', { exact: true }).locator('../..').locator('select');
    await operatorSelect.selectOption(String(operator.numero_nomina));
    const segment = page.getByText('Operador 1', { exact: true }).locator('..');
    await segment.locator('select').selectOption(String(operator.id));
    await page.getByLabel('Desde (m)').fill('0');
    await page.getByLabel('Hasta (m)').fill('100');
    journal({ event: 'ROLL_DISPATCH_ARMED', runId: Number(started.runId), qr, meters: 100, kg: 6.5, recipients });
    const result = await h.performUiWrite(page, { pathname: '/api/telares/runs/finish-roll', label: 'RUN-01 roll',
      validatePayload: p => check(Number(p?.run_id) === Number(started.runId) && Number(p.meters) === 100 && Number(p.weight_kg) === 6.5 &&
        Number(p.shift_supervisor_id) === Number(supervisor.id) && p.operator_segments?.length === 1 &&
        Number(p.operator_segments[0].operator_id) === Number(operator.id) && Number(p.operator_segments[0].meters_start) === 0 &&
        Number(p.operator_segments[0].meters_end) === 100 && norm(p.virgin_qr_code) === norm(qr) &&
        JSON.stringify(p.custom_route) === JSON.stringify(s.route || ['TELARES', 'LAMINADO', 'CORTE']) &&
        typeof p.idempotency_key === 'string' && p.idempotency_key.length >= 16, 'roll payload'),
      action: () => page.getByRole('button', { name: /REGISTRAR ROLLO/ }).click() });
    check(result.body?.success && Number(result.body?.roll?.id) > 0 && result.body.backflush?.length === 1 &&
      Number(result.body.backflush[0].theoretical_kg) === 6.5, 'backflush response mismatch');
    const trace = await h.apiGet(page, '/api/telares/viajero/' + encodeURIComponent(qr));
    check(Number(trace.id) === Number(result.body.roll.id) && Number(trace.run_id) === Number(started.runId) &&
      Number(trace.meters) === 100 && Number(trace.weight_kg) === 6.5 && trace.genealogy_tree?.exact_source_entries === true &&
      trace.genealogy_tree?.raw_materials?.length === 6 && trace.consumptions?.length === 1 &&
      Number(trace.consumptions[0].theoretical_kg) === 6.5, 'roll genealogy readback mismatch');
    const updated = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    check(Number(updated?.current_wip_kg) === 0.7, 'remaining fileta mass mismatch');
    await industrialGlobalSetup();
    journal({ event: 'ROLL_VERIFIED', runId: Number(started.runId), rollId: Number(trace.id), qr, remainingKg: 0.7, guards: 60 });
  } finally { await listingContext.close(); await context.close(); release(); }
});
test('RUN-01 finalize the loom run', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_ROLL_VISIBLE !== '1', 'Explicit roll opt-in required.');
  gate();
  const { instanceId, chain, s } = chainContext(), roll = readJournal('run01-roll', s, chain, 'ROLL_VERIFIED');
  const release = h.acquireWriteLock(), context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    await loginGlobal(page, instanceId);
    const loom = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    check(loom?.runs?.length === 1 && Number(loom.runs[0].id) === Number(roll.runId) &&
      Number(loom.runs[0].rolls_produced_count) === 1 && Number(loom.current_wip_kg) === 0.7, 'run cannot be finalized');
    const journal = journalFor('run01-loom-finish', s, chain, instanceId);
    await selectLoom(page, s);
    await page.locator('#stage-tab-RUN').click();
    page.once('dialog', d => d.accept());
    journal({ event: 'FINISH_DISPATCH_ARMED', runId: Number(roll.runId) });
    const result = await h.performUiWrite(page, { pathname: '/api/telares/runs/' + Number(roll.runId) + '/finish',
      label: 'RUN-01 finish run', validatePayload: p => check(p && !p.notes, 'finish payload'),
      action: () => page.getByRole('button', { name: 'Finalizar corrida' }).click() });
    check(result.body?.success && result.body.run?.status === 'FINALIZADA' && Number(result.body.run.id) === Number(roll.runId) &&
      Number(result.body.run.meters_produced) === 100 && Number(result.body.run.total_weight_produced_kg) === 6.5,
      'finalized run mismatch');
    const after = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    check(after?.status === 'DISPONIBLE' && !(after.runs || []).length && Number(after.current_wip_kg) === 0.7, 'final loom readback mismatch');
    await industrialGlobalSetup();
    journal({ event: 'RUN01_FINAL_VERIFIED', runId: Number(roll.runId), rollId: Number(roll.rollId), qr: roll.qr, guards: 60 });
  } finally { await context.close(); release(); }
});
