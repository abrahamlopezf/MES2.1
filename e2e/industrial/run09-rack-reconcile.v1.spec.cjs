'use strict';
// Never submits an operational mutation. A verified result may be sealed locally.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { readAlternateChain, assertAlternateBinding } = require('./run09-alternate-sealed-source.v1.cjs');
const c = require('./run09-rack-change-contract.v1.cjs');
const { assertRackJournal, assertEntries, assertNotPersisted, sealDocument, check } = require('./run09-rack-reconcile-proof.v1.cjs');
const { readRows } = require('./run09-ui-preconditions.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const envReader = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const STORE = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001';
function read(name) { return h.protectedRead(path.join(STORE, name), STORE, 'RUN-09 reconciliation'); }

test('RUN-09 read-only reconciliation of uncertain rack scan', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN09_RECONCILE !== '1', 'Explicit read-only reconciliation required.');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(), chain = readAlternateChain(instanceId);
  const binding = JSON.parse(read('run09-rack-binding.v1.json')), evidence = JSON.parse(read('run09-rack-source.v1.json'));
  c.verifySource({ binding, evidence, expectedInstanceId: instanceId });
  assertAlternateBinding(chain, binding, evidence);
  const prior = assertRackJournal(read(`run09-rack-v2-${binding.executionKey}.jsonl`), binding, instanceId, chain.fileSha256);
  const release = h.acquireWriteLock();
  let context, client, open = false;
  try {
    await industrialGlobalSetup();
    context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    await context.route(`${API}/api/**`, async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin === API && (['GET', 'HEAD', 'OPTIONS'].includes(req.method()) ||
          (req.method() === 'POST' && url.pathname === '/api/auth/login'))) return route.continue();
      return route.abort();
    });
    const page = await context.newPage();
    const health = await page.request.get(API + '/api/health/test-target', { timeout: 15000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(page, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const [racksData, balance, scans, queuesData] = await Promise.all([
      h.apiGet(page, '/api/extrusion/racks'), h.apiGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(binding.mixtureQr)),
      Promise.all(binding.tokens.map(t => h.apiGet(page, '/api/traceability/scan/' + encodeURIComponent(t.code)))),
      h.apiGet(page, '/api/extrusion/queue'),
    ]);
    const racks = readRows(racksData);
    const env = envReader.loadProtectedConfig();
    client = await admin.openTargetConnection(env);
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='15s'");
    await admin.assertTarget(client, env);
    const { rows: entries } = await client.query(`SELECT id,queue_id,shift_session_id,extruder_id,mixture_qr,rack_id,
      pti_product_id,pieces,net_weight_kg,mixture_consumed_kg,standard_unit_weight_kg,voided_at,notes
      FROM public.extrusion_production_entries WHERE rack_id=ANY($1::integer[]) ORDER BY id`, [prior.racks.map(r => r.id)]);
    await client.query('ROLLBACK'); open = false;
    const selected = prior.racks.map(r => {
      const found = racks.filter(x => Number(x.id) === r.id && x.qr_code === r.qrCode);
      check(found.length === 1); return found[0];
    });
    const observed = { entryCount: entries.length, batchKg: balance?.batch_size_kg, goodKg: balance?.good_output_kg,
      scrapKg: balance?.total_scrap_kg, remainingKg: balance?.remaining_mixture_kg,
      racks: selected.map(r => ({ id: r.id, quantity: r.current_quantity, custodyShiftSessionId: r.custody_shift_session_id })) };
    console.log('RUN-09 read-only observed state:', JSON.stringify(observed));
    if (entries.length === 0) {
      assertNotPersisted({ entries, racks, scans, balance, queues: readRows(queuesData) }, prior, binding);
      await industrialGlobalSetup();
      if (process.env.TRACEFLOW_RUN09_RECONCILE_SEAL === '1') {
        const document = sealDocument({ format: 'traceflow-run09-rack-negative-reconciliation-v1', status: 'SCAN_NOT_PERSISTED',
          readOnly: true, guards: 60, instanceId, chainSha256: chain.fileSha256, priorJournalSha256: prior.sha256,
          namespace: binding.namespace, queueId: binding.queueId, shiftSessionId: binding.shiftSessionId,
          racks: prior.racks, observed });
        const file = path.join(STORE, `run09-rack-negative-reconciliation.v1.${binding.executionKey}.json`);
        const fd = fs.openSync(file, 'wx', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify(document, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        console.log('RUN-09 negative readback sealed:', path.basename(file));
      }
      return;
    }
    assertEntries(entries, prior.racks, binding);
    check(selected.every(r => Number(r.current_quantity) === 100 && Number(r.current_pti_product_id) === Number(binding.ptiProductId) &&
      Number(r.custody_shift_session_id) === Number(binding.shiftSessionId)));
    c.verifyResult(binding, { balance, racks, scans, entries });
    for (const [i, scan] of scans.entries()) {
      const entry = entries.find(e => Number(e.rack_id) === prior.racks[i].id);
      const events = (scan.traceability_events || []).filter(e => e.event_type === 'PRODUCCION_EXTRUSION' &&
        String(e.entity_id) === String(entry.id) && Number(e.metadata?.production_entry_id) === Number(entry.id));
      check(events.length === 1 && Number(events[0].metadata?.net_weight_kg) === 90);
    }
    await industrialGlobalSetup();
    if (process.env.TRACEFLOW_RUN09_RECONCILE_SEAL === '1') {
      const document = { format: 'traceflow-run09-rack-reconciliation-v1', status: 'PERSISTED_READBACK_VERIFIED', testOnly: true,
        instanceId, chainSha256: chain.fileSha256, priorJournalSha256: prior.sha256, namespace: binding.namespace,
        queueId: binding.queueId, shiftSessionId: binding.shiftSessionId, rackIds: prior.racks.map(r => r.id),
        productionEntryIds: entries.map(e => e.id), observed, guards: 60, readOnly: true };
      const envelope = { ...document, sha256: crypto.createHash('sha256').update(JSON.stringify(document)).digest('hex') };
      const file = path.join(STORE, `run09-rack-reconciliation.v1.${binding.executionKey}.json`), fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(envelope, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      console.log('RUN-09 persisted readback sealed:', path.basename(file));
    }
  } finally {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (client) await client.end().catch(() => {});
    await context?.close(); release();
  }
});
