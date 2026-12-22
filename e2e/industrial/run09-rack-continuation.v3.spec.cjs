'use strict';
// One guarded scan using the two existing racks. Never creates another rack.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { readAlternateChain, assertAlternateBinding } = require('./run09-alternate-sealed-source.v1.cjs');
const c = require('./run09-rack-change-contract.v1.cjs');
const proof = require('./run09-rack-reconcile-proof.v1.cjs');
const { readRows, selectActiveMix, openSecondaryOptions } = require('./run09-ui-preconditions.v1.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');
const { clearNonBlockingToasts } = require('./industrial-visible-toast-clear.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const envReader = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const STORE = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001', UI = 'http://127.0.0.1:5174';
const REVIEWED_NEGATIVE_FILE_SHA256 = '5369704fc428d4116a82460c2ea2f4d9465ea9f13579ce9a1600b7799cb663b0';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function read(name) { return h.protectedRead(path.join(STORE, name), STORE, 'RUN-09 continuation'); }
async function readEntries(rackIds, instanceId) {
  const env = envReader.loadProtectedConfig();
  proof.check(env.DB_TEST_INSTANCE_ID === instanceId);
  const client = await admin.openTargetConnection(env); let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='15s'");
    await admin.assertTarget(client, env);
    const { rows } = await client.query(`SELECT id,queue_id,shift_session_id,extruder_id,mixture_qr,rack_id,pti_product_id,
      pieces,net_weight_kg,mixture_consumed_kg,standard_unit_weight_kg,voided_at,notes
      FROM public.extrusion_production_entries WHERE rack_id=ANY($1::integer[]) ORDER BY id`, [rackIds]);
    await client.query('ROLLBACK'); open = false; return rows;
  } finally { if (open) await client.query('ROLLBACK').catch(() => {}); await client.end().catch(() => {}); }
}

test('RUN-09 resume only the unpersisted scan with existing racks', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN09_CONTINUE !== '1', 'Explicit reviewed continuation required.');
  proof.check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-09' && process.env.TRACEFLOW_RUN09_ALTERNATE_REVIEWED === '1');
  const reviewedHash = REVIEWED_NEGATIVE_FILE_SHA256;
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(), chain = readAlternateChain(instanceId);
  const binding = JSON.parse(read('run09-rack-binding.v1.json')), source = JSON.parse(read('run09-rack-source.v1.json'));
  c.verifySource({ binding, evidence: source, expectedInstanceId: instanceId }); assertAlternateBinding(chain, binding, source);
  const prior = proof.assertRackJournal(read(`run09-rack-v2-${binding.executionKey}.jsonl`), binding, instanceId, chain.fileSha256);
  const negativeRaw = read(`run09-rack-negative-reconciliation.v1.${binding.executionKey}.json`);
  proof.check(hash(negativeRaw) === reviewedHash.toLowerCase());
  const negative = proof.verifyNegativeSeal(JSON.parse(negativeRaw), { instanceId, chainSha256: chain.fileSha256,
    namespace: binding.namespace, queueId: binding.queueId, shiftSessionId: binding.shiftSessionId, racks: prior.racks });
  proof.check(negative.observed.entryCount === 0 && Number(negative.observed.remainingKg) === 250);
  const release = h.acquireWriteLock(); let context;
  try {
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, `run09-rack-v3-${binding.executionKey}.jsonl`),
      { event: 'CONTINUATION_STARTED', namespace: binding.namespace, instanceId, chainSha256: chain.fileSha256,
        priorJournalSha256: prior.sha256, negativeFileSha256: reviewedHash.toLowerCase(), guards: 60 });
    context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    const page = await context.newPage();
    const health = await page.request.get(API + '/api/health/test-target', { timeout: 15000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(page, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const session = await h.apiGet(page, '/api/extrusion/shifts/session/active');
    const actor = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    proof.check(session?.status === 'ABIERTO' && !session.is_expired && !session.handoff_ready_at && Number(session.id) === Number(binding.shiftSessionId) &&
      Number(session.supervisor_id || session.supervisor?.id) === actor.userId);
    const rackIds = prior.racks.map(r => r.id);
    async function fresh() {
      const [queues, racks, balance, scans, entries] = await Promise.all([
        h.apiGet(page, '/api/extrusion/queue'), h.apiGet(page, '/api/extrusion/racks'),
        h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(binding.mixtureQr)),
        Promise.all(binding.tokens.map(t => h.apiGet(page, '/api/traceability/scan/' + encodeURIComponent(t.code)))), readEntries(rackIds, instanceId) ]);
      return { queues: readRows(queues), racks: readRows(racks), balance, scans, entries };
    }
    function verifyFresh(state) {
      proof.assertNotPersisted(state, prior, binding);
      assertIsolatedRackAllocation({ racks: state.racks, fixtureRackIds: rackIds,
        ptiProductId: binding.ptiProductId, shiftSessionId: binding.shiftSessionId });
      proof.check(prior.racks.every(r => state.racks.some(x => Number(x.id) === r.id && x.qr_code === r.qrCode &&
        Number(x.max_capacity) === 100 && x.custody_shift_session_id == null)));
    }
    verifyFresh(await fresh());
    // Creating a rack selects it in the UI. A normal navigation resets that
    // selection so the backend can allocate across the two verified racks.
    await page.goto(UI + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    await selectActiveMix(page, binding);
    await page.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await page.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill('200');
    const secondary = await openSecondaryOptions(page);
    await secondary.scrapWeight.fill('10'); await secondary.reason.selectOption('DESPERDICIO_OPERATIVO');
    await page.getByPlaceholder('Ej. natural, azul, negro').fill(binding.color);
    await page.getByPlaceholder('Observaciones de empaque, lote o turno...').fill(`[TEST_ONLY ${binding.namespace}] Synthetic rack change; no physical weighing asserted.`);
    await clearNonBlockingToasts(page);
    verifyFresh(await fresh()); await industrialGlobalSetup();
    let count = 0, invalid = false;
    const route = async intercept => {
      const request = intercept.request(), url = new URL(request.url());
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return intercept.continue();
      try {
        proof.check(url.origin === API && url.pathname === '/api/extrusion/rack/scan' && request.method() === 'POST' && ++count === 1);
        const payload = request.postDataJSON(); c.verifyScanPayload(binding, payload);
        proof.check(payload.shift_code === session.shift_code && Object.keys(payload).every(k =>
          ['pti_material_id','extruder_id','estimated_scrap_weight_kg','scrap_reason','scrap_category','scrap_color','shift_code','notes','quantity'].includes(k)));
        journal({ event: 'SCAN_REQUEST_VALIDATED', route: url.pathname });
        return intercept.continue();
      } catch (error) { invalid = true; journal({ event: 'SCAN_REQUEST_BLOCKED', code: error.code || 'PAYLOAD_MISMATCH' }); return intercept.abort(); }
    };
    await page.route('**/api/**', route);
    let response;
    try {
      journal({ event: 'UI_DISPATCH_ARMED', route: '/api/extrusion/rack/scan' });
      [response] = await Promise.all([page.waitForResponse(r => new URL(r.url()).origin === API &&
        new URL(r.url()).pathname === '/api/extrusion/rack/scan' && r.request().method() === 'POST', { timeout: 30000 }),
        page.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click()]);
      proof.check(!invalid && count === 1 && response.ok());
      journal({ event: 'UI_RESPONSE', status: response.status(), route: '/api/extrusion/rack/scan' });
    } finally { await page.unroute('**/api/**', route); }
    const [racks, balance, scans, entries] = await Promise.all([h.apiGet(page, '/api/extrusion/racks'),
      h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(binding.mixtureQr)),
      Promise.all(binding.tokens.map(t => h.apiGet(page, '/api/traceability/scan/' + encodeURIComponent(t.code)))), readEntries(rackIds, instanceId)]);
    proof.assertEntries(entries, prior.racks, binding);
    const rows = readRows(racks);
    proof.check(rows.filter(r => rackIds.includes(Number(r.id))).every(r => Number(r.custody_shift_session_id) === Number(binding.shiftSessionId)));
    c.verifyResult(binding, { balance, racks: rows, scans, entries });
    for (const [i, scan] of scans.entries()) {
      const entry = entries.find(e => Number(e.rack_id) === prior.racks[i].id);
      proof.check((scan.traceability_events || []).filter(e => e.event_type === 'PRODUCCION_EXTRUSION' && String(e.entity_id) === String(entry.id) &&
        Number(e.metadata?.production_entry_id) === Number(entry.id) && Number(e.metadata?.net_weight_kg) === 90).length === 1);
    }
    await industrialGlobalSetup();
    journal({ event: 'RACK_CHANGE_READBACK_VERIFIED', queueId: binding.queueId, rackIds, productionEntryIds: entries.map(e => e.id), guards: 60 });
  } finally { await context?.close(); release(); }
});
