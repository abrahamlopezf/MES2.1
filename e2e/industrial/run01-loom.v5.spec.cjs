'use strict';
const { test, expect } = require('@playwright/test');
const { h, check, norm, path, STORE, UI, chainContext, readJournal, loginSupervisor, assertEmptyLoom, assertLoaded,
  selectLoom, industrialGlobalSetup } = require('./run01-loom.v5.cjs');
test('RUN-01 load the isolated loom from the released weighed rack', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_LOOM_VISIBLE !== '1', 'Explicit loom opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01', 'exclusive review required');
  const { instanceId, chain, s } = chainContext();
  const closure = readJournal('run01-closure', s, chain, 'CLOSURE_VERIFIED');
  const release = h.acquireWriteLock(), context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    await loginSupervisor(page, instanceId);
    const loom = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    assertEmptyLoom(loom, s);
    const mode = await h.apiGet(page, '/api/telares/pti-transfer-mode');
    check(mode.transfer_mode === 'RACK_PARTIAL', 'partial rack transfer mode required');
    const rack = h.records(await h.apiGet(page, '/api/telares/pti-racks')).find(r => Number(r.id) === Number(closure.rackId));
    check(rack && norm(rack.qr_code) === norm(closure.rackQr) && Number(rack.current_pti_product_id) === Number(s.ptiProductId) &&
      Number(rack.current_quantity) === 100 && rack.custody_shift_session_id == null && rack.weighing_matches_balance === true &&
      Number(rack.weighed_material_net_weight_kg) === 90, 'released weighed fixture required');
    const bom = h.records(await h.apiGet(page, '/api/telares/boms')).find(b => Number(b.id) === Number(s.bomId));
    check(bom?.is_active && !bom.is_provisional && bom.code === s.bomCode &&
      (bom.items || []).some(i => Number(i.pti_product_id) === Number(s.ptiProductId)), 'sealed compatible BOM required');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-loom-load.v5.' + s.executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', chainSha256: chain.fileSha256, instanceId, guards: 60 });
    await selectLoom(page, s);
    await page.getByRole('button', { name: 'Cargar Fileta' }).click();
    const dialog = page.getByRole('dialog', { name: 'Transferir PTI a la fileta' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Escanear QR del rack de PTI' }).click();
    await h.fillManualScanner(page, rack.qr_code);
    await dialog.getByLabel('Carretes a retirar').fill('8');
    await dialog.getByRole('button', { name: 'Revisar transferencia' }).click();
    journal({ event: 'LOAD_DISPATCH_ARMED', rackId: Number(rack.id), loomId: Number(s.loomId), spools: 8 });
    await h.performUiWrite(page, { pathname: '/api/telares/looms/' + Number(s.loomId) + '/load-creel', label: 'RUN-01 fileta',
      validatePayload: p => check(Number(p?.bom_id) === Number(s.bomId) && p.rack_transfers?.length === 1 &&
        Number(p.rack_transfers[0].rack_id) === Number(rack.id) && norm(p.rack_transfers[0].scanned_qr) === norm(rack.qr_code) &&
        Number(p.rack_transfers[0].spools_to_load) === 8, 'fileta payload'),
      action: () => dialog.getByRole('button', { name: 'Confirmar y transferir' }).click() });
    const loaded = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    assertLoaded(loaded, s);
    const remaining = h.records(await h.apiGet(page, '/api/extrusion/racks')).find(r => Number(r.id) === Number(rack.id));
    check(Number(remaining?.current_quantity) === 92, 'source balance mismatch');
    await industrialGlobalSetup();
    journal({ event: 'LOOM_LOAD_VERIFIED', loomId: Number(s.loomId), rackId: Number(rack.id), spools: 8, kg: 7.2, guards: 60 });
  } finally { await context.close(); release(); }
});
test('RUN-01 start the isolated loom run', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_LOOM_VISIBLE !== '1', 'Explicit loom opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01', 'exclusive review required');
  const { instanceId, chain, s } = chainContext();
  readJournal('run01-loom-load', s, chain, 'LOOM_LOAD_VERIFIED');
  const release = h.acquireWriteLock(), context = await browser.newContext();
  try {
    await industrialGlobalSetup();
    const page = await context.newPage();
    await loginSupervisor(page, instanceId);
    const loom = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    assertLoaded(loom, s);
    check(!(loom.runs || []).length, 'loom already has an active run');
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-loom-start.v5.' + s.executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', chainSha256: chain.fileSha256, instanceId, guards: 60 });
    await selectLoom(page, s);
    await page.getByPlaceholder('Ej. 1,000').fill('100');
    await page.getByRole('button', { name: 'Continuar a corrida' }).click();
    await page.getByRole('button', { name: 'Iniciar Corrida de Producción' }).click();
    await expect(page.getByText('Confirmar inicio de corrida')).toBeVisible();
    journal({ event: 'START_DISPATCH_ARMED', loomId: Number(s.loomId), meters: 100 });
    const result = await h.performUiWrite(page, { pathname: '/api/telares/runs/start', label: 'RUN-01 start loom',
      validatePayload: p => check(Number(p?.loom_id) === Number(s.loomId) && Number(p.bom_id) === Number(s.bomId) &&
        Number(p.meters_planned) === 100 && ['TURNO_1', 'TURNO_2', 'TURNO_3'].includes(p.shift), 'start payload'),
      action: () => page.getByRole('button', { name: 'Confirmar e iniciar' }).click() });
    const running = h.records(await h.apiGet(page, '/api/telares/looms')).find(l => Number(l.id) === Number(s.loomId));
    const run = (running?.runs || []).find(r => r.status === 'EN_PROCESO' && Number(r.bom_id) === Number(s.bomId));
    check(run && Number(run.id) === Number(result.body?.id) && Number(run.meters_planned) === 100, 'run readback mismatch');
    await industrialGlobalSetup();
    journal({ event: 'LOOM_START_VERIFIED', runId: Number(run.id), loomId: Number(s.loomId), guards: 60 });
  } finally { await context.close(); release(); }
});
