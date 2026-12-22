'use strict';

// Preparation only. It cannot certify RUN-01. All mutations use existing
// authenticated application UI forms or the scoped QR generator.
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { readRun01Catalog } = require('./run01-catalog-binding.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { assertCatalogReadback } = require('./run01-preparation.v5.cjs');
const { scopeFor, assertOdcCaptureReady } = require('./industrial-odc-notification-proof.v1.cjs');
const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001';
function check(ok, message) {
  if (!ok) throw Object.assign(new Error('RUN-01 preparation refused: ' + message), { code: 'RUN01_PREP_REFUSED' });
}
const norm = (v) => String(v || '').trim().toUpperCase();

test('RUN-01 v5 prepare isolated receipt, fulfilled ODC and approved mixture', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN01_PREP_VISIBLE !== '1', 'Explicit preparation opt-in required.');
  check(process.env.TRACEFLOW_RUN01_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-01',
    'review and exclusive RUN-01 lease required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL);
  const chain = readRun01Catalog({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  const s = chain.document.scenario, catalog = chain.document.catalog;
  const plan = { runId: 'RUN-01', fixtureNamespace: s.namespace, extruderId: s.extruderId, references: { materialIds: s.materialIds } };
  const release = h.acquireWriteLock();
  const contexts = [];
  try {
    await industrialGlobalSetup();
    const makePage = async () => { const c = await browser.newContext(); contexts.push(c); return c.newPage(); };
    const admin = await makePage(), processPage = await makePage(), stock = await makePage(), loomPage = await makePage();
    const response = await processPage.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(response.status(), await response.json(), instanceId);
    await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, h.loadActor('SUP_ALM', 'ALMACEN'), 'SUP_ALM', 'ALMACEN');
    await h.loginVisible(loomPage, h.loadActor('SUPERVISOR_TELARES', 'TELARES'), 'SUPERVISOR_TELARES', 'TELARES');
    const adminMe = h.assertAuthMe(await h.apiGet(admin, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    const processMe = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage','qr.read']);
    check(validateWarehouseObserverIdentity(200, await h.apiGet(stock, '/api/auth/me'), adminMe.areaId).valid, 'warehouse observer required');
    const approver = h.loadMixApprover();
    assertSeparateApprover(approver, processMe.userId);
    const [session, groups, materialData, units, locations, areas, batches, formula, ptis, boms, looms] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/shifts/session/active'), h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(admin, '/api/materials?pageSize=10000'), h.apiGet(admin, '/api/material-units?pageSize=10000'),
      h.apiGet(admin, '/api/locations?pageSize=10000'), h.apiGet(processPage, '/api/areas'),
      h.apiGet(processPage, '/api/qr/batches?limit=500'), h.apiGet(processPage, '/api/extrusion/formulas/' + s.formulaId),
      h.apiGet(processPage, '/api/extrusion/pti-products?is_active=true'), h.apiGet(loomPage, '/api/telares/boms'),
      h.apiGet(loomPage, '/api/telares/looms'),
    ]);
    check(session?.status === 'ABIERTO' && session.is_expired !== true && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === processMe.userId, 'an owned active shift is required');
    const group = h.records(groups).find(g => Number(g.machine?.id) === Number(s.extruderId));
    check(group && !group.active && !(group.waiting || []).length && !(group.paused || []).length, 'the target extruder must be idle');
    check(!h.records(batches).some(b => String(b.notes || '').includes(s.namespace)), 'namespace already used; inspect prior journal');
    const materials = s.materialIds.map(id => h.records(materialData).find(m => Number(m.id) === Number(id)));
    const pti = h.records(ptis).find(p => Number(p.id) === Number(s.ptiProductId));
    const bom = h.records(boms).find(b => Number(b.id) === Number(s.bomId));
    const loom = h.records(looms).find(l => Number(l.id) === Number(s.loomId));
    assertCatalogReadback(s, catalog, materials, formula, pti, bom, loom);
    const formulaRef = { formulaId: s.formulaId, formulaCode: s.formulaCode, ptiProductId: s.ptiProductId, color: 'AZUL' };
    const recipe = h.buildRecipe(formula, formulaRef, s.materialIds);
    const notificationScope = scopeFor({ namespace: s.namespace, actorId: processMe.userId, recipe });
    await assertOdcCaptureReady(processPage, notificationScope, instanceId);
    const location = h.records(locations).find(l => norm(l.code) === 'TEST_ONLY_QA_RECEIVING' && l.is_active === true);
    const area = h.records(areas).find(a => norm(a.code) === 'ALMACEN' && a.is_active === true);
    check(location && area && Number(location.area_id ?? location.area?.id) === Number(area.id), 'TEST_ONLY receiving location required');
    const rows = [];
    for (const material of materials) {
      const unit = h.records(units).find(u => Number(u.id) === Number(material.base_unit_id || material.base_unit?.id) && norm(u.code) === 'KG' && u.is_active === true);
      const lots = h.records(await h.apiGet(stock, '/api/warehouse/inventory/' + material.id + '/lotes'));
      check(unit && !lots.some(l => l.is_active === true && Number(l.available_amount) > 0), 'material must have no available stock and use KG');
      rows.push({ material, unit, quantity: recipe.items.find(r => r.materialId === Number(material.id))?.quantity });
    }
    check(rows.every(r => r.quantity > 0), 'all six recipe quantities required');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run01-preparation.v5.' + s.executionKey + '.journal.jsonl'), {
      event: 'PREFLIGHT_VERIFIED', runId: 'RUN-01', instanceId, chainSha256: chain.fileSha256, namespace: s.namespace, guards: 60,
    });
    const materialBatch = await h.createQrBatchThroughApi(admin, { area: 'ALMACEN', quantity: 6, namespace: s.namespace,
      label: 'material inputs', journal, qrReadPage: processPage, runId: 'RUN-01' });
    const containerBatch = await h.createQrBatchThroughApi(admin, { area: 'EXTRUSION', quantity: 1, namespace: s.namespace,
      label: 'mix container', journal, qrReadPage: processPage, runId: 'RUN-01' });
    const receipts = [];
    for (const [index, row] of rows.entries()) {
      const token = materialBatch.tokens[index];
      const receipt = await h.receiveMaterialThroughUi(admin, { namespace: s.namespace, material: row.material, unit: row.unit,
        location, qrCode: token.code, batch: materialBatch.batch, token, quantity: row.quantity, receiptIndex: index + 1,
        journal, stockPage: stock, runId: 'RUN-01' });
      receipts.push({ ...receipt, internalCode: row.material.internal_code });
    }
    const children = await fulfillOrder({ admin, processPage, plan, receipts, areaId: processMe.areaId, journal, notificationScope });
    const mix = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: formulaRef, recipe,
      containerQr: containerBatch.tokens[0].code, approver, actorUserId: processMe.userId, sessionId: session.id,
      journal, runId: 'RUN-01', expectedMaterialQrCodes: children });
    // An idle machine still requires the approved queue activation action.
    // Never interrupt another active queue or invent purge measurements.
    if (mix.row.status === 'EN_ESPERA') {
      const live = h.records(await h.apiGet(processPage, '/api/extrusion/queue'))
        .find(g => Number(g.machine?.id) === Number(s.extruderId));
      const waiting = live?.waiting || [];
      check(live && !live.active && !live.paused?.length && waiting.length === 1 &&
        Number(waiting[0].id) === Number(mix.row.id) && waiting[0].allowed_actions?.includes('SWITCH_QUEUE') &&
        waiting[0].actionContract?.verified === true && waiting[0].actionContract?.allowedAction === 'SWITCH_QUEUE' &&
        waiting[0].actionContract?.route === 'POST /queue/switch',
        'only the exact waiting queue on an idle machine may be activated');
      await processPage.goto('http://127.0.0.1:5174/extrusion/board', { waitUntil: 'domcontentloaded' });
      const nav = processPage.getByRole('group', { name: 'Seleccionar extrusora' });
      await nav.getByRole('button').filter({ hasText: live.machine.name }).click();
      const details = processPage.locator('#selected-machine-details');
      await expect(details.getByText(mix.row.consumption_order_qr_id, { exact: true })).toBeVisible();
      await details.getByRole('button', { name: 'Priorizar / Activar' }).click();
      journal({ event: 'ACTIVATE_DISPATCH_ARMED', queueId: Number(mix.row.id) });
      await h.performUiWrite(processPage, { pathname: '/api/extrusion/queue/switch', label: 'RUN-01 activate',
        validatePayload: p => check(Number(p?.queue_id) === Number(mix.row.id) &&
          !p.purge_weight_kg && !p.purge_percentage && !p.remnant_weight_kg, 'activation request mismatch'),
        action: () => processPage.getByRole('button', { name: 'Confirmar e Iniciar Nueva Mezcla' }).click() });
    } else check(mix.row.status === 'ACTIVA', 'unexpected queue state');
    const finalGroup = h.records(await h.apiGet(processPage, '/api/extrusion/queue'))
      .find(g => Number(g.machine?.id) === Number(s.extruderId));
    check(Number(finalGroup?.active?.id) === Number(mix.row.id) && finalGroup.active.status === 'ACTIVA',
      'activation did not persist');
    await industrialGlobalSetup();
    journal({ event: 'PREPARATION_READBACK_VERIFIED', queueId: Number(mix.row.id), qr: mix.row.consumption_order_qr_id,
      shiftSessionId: Number(session.id), guards: 60, chainSha256: chain.fileSha256 });
  } finally {
    for (const c of contexts) await c.close();
    release();
  }
});

