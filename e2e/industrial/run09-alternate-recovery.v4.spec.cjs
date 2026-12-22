'use strict';
// Recovery from the single reviewed pre-MIX checkpoint. Never creates QR batches,
// receipts or orders. Any ambiguous dispatch prevents another attempt.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('@playwright/test');
const { h, check, norm, STORE, API, industrialGlobalSetup } = require('./run01-loom.v5.cjs');
const { readAlternateChain } = require('./run09-alternate-sealed-source.v1.cjs');
const { assertRun09RecoveryJournal } = require('./run09-alternate-recovery-proof.v1.cjs');
const { assertPriorRecovery } = require('./run09-alternate-retry-proof.v2.cjs');
const { assertPriorV2 } = require('./run09-alternate-retry-proof.v3.cjs');
const { assertPriorV3 } = require('./run09-alternate-retry-proof.v4.cjs');
const { verifyOrder } = require('./run04-05-odc-ui.v3.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { activateQueueThroughUi } = require('./run07-queue-activation-ui.v1.cjs');
const { TARGET_IDENTITY, assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { readRows, assertEmptyStock, assertNoForeignEligibleRacks } = require('./run09-ui-preconditions.v1.cjs');
const contract = require('./run09-rack-change-contract.v1.cjs');

const REVIEWED_JOURNAL_SHA256 = 'b531c60d02d1c33310503f093178c912f7dbab84c0f1f327b22580765df2a6f3';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function writeOnce(name, value) {
  const fd = fs.openSync(path.join(STORE, name), 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
// Bound browser fetch GETs as well as Playwright actions. Mutations are not
// retried or altered. Only the exact local industrial API is affected.
function boundIndustrialReads() {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.origin !== 'http://127.0.0.1:4001' || method !== 'GET') return originalFetch(input, init);
    const signal = init?.signal || (input instanceof Request ? input.signal : null);
    const timeout = AbortSignal.timeout(15000);
    // Keep the deadline active through response.json(), including a stalled body.
    return originalFetch(input, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
}

test('RUN-09 recovery after verified ODC, without repeating setup', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN09_ALTERNATE_RECOVER !== '1' || process.env.TRACEFLOW_RUN09_ALTERNATE_RETRY !== '1', 'Explicit chained recovery opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-09' && process.env.TRACEFLOW_RUN09_ALTERNATE_REVIEWED === '1', 'exclusive reviewed recovery required');
  const instanceId = readIndustrialExpectedInstanceId(), chain = readAlternateChain(instanceId), e = chain.document.extensionEvidence;
  const s = { ...e.scenarios.run06, extruderId: Number(e.references.destinationExtruderId) };
  const executionKey = e.references.executionKey, namespace = 'TEST_ONLY:TF-RUN-09-' + executionKey;
  const originalPath = path.join(STORE, 'run09-alternate-preparation.v1.' + executionKey + '.journal.jsonl');
  const original = h.protectedRead(originalPath, STORE, 'RUN-09 original journal');
  check(hash(original) === REVIEWED_JOURNAL_SHA256, 'original journal differs from the reviewed checkpoint');
  const proof = assertRun09RecoveryJournal(original.trim().split(/\r?\n/).map(JSON.parse),
    { namespace, instanceId, chainSha256: chain.fileSha256, materialIds: s.materialIds });
  const prior = h.protectedRead(path.join(STORE, 'run09-alternate-recovery.v1.' + executionKey + '.journal.jsonl'), STORE, 'RUN-09 previous recovery journal');
  const retryProof = assertPriorRecovery(prior, { namespace, instanceId, chainSha256: chain.fileSha256, originalSha256: REVIEWED_JOURNAL_SHA256 });
  const priorV2 = h.protectedRead(path.join(STORE, 'run09-alternate-recovery.v2.' + executionKey + '.journal.jsonl'), STORE, 'RUN-09 second recovery journal');
  const retryV2 = assertPriorV2(priorV2, { namespace, instanceId, chainSha256: chain.fileSha256, originalSha256: REVIEWED_JOURNAL_SHA256 });
  const priorV3 = h.protectedRead(path.join(STORE, 'run09-alternate-recovery.v3.' + executionKey + '.journal.jsonl'), STORE, 'RUN-09 third recovery journal');
  const retryV3 = assertPriorV3(priorV3, { namespace, instanceId, chainSha256: chain.fileSha256, originalSha256: REVIEWED_JOURNAL_SHA256 });
  for (const name of ['run09-rack-source.v1.json', 'run09-rack-binding.v1.json']) check(!fs.existsSync(path.join(STORE, name)), 'source already sealed');
  const release = h.acquireWriteLock(), contexts = [];
  try {
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run09-alternate-recovery.v4.' + executionKey + '.journal.jsonl'),
      { event: 'RECOVERY_RETRY_V4_PREFLIGHT_VERIFIED', namespace, instanceId, chainSha256: chain.fileSha256,
        originalSha256: REVIEWED_JOURNAL_SHA256, priorRecoverySha256: retryProof.sha256, priorV2Sha256: retryV2.sha256,
        priorV3Sha256: retryV3.sha256, guards: 60 });
    const make = async () => {
      const context = await browser.newContext({ serviceWorkers: 'block' }); contexts.push(context);
      context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
      await context.addInitScript(boundIndustrialReads);
      const page = await context.newPage(), waitForResponse = page.waitForResponse.bind(page);
      // Shared helpers sometimes specify a longer response timeout explicitly.
      page.waitForResponse = (predicate, options = {}) => waitForResponse(predicate, { ...options, timeout: Math.min(options.timeout || 15000, 15000) });
      return page;
    };
    const admin = await make(), processPage = await make(), stock = await make();
    const health = await processPage.request.get(API + '/api/health/test-target', { timeout: 15000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    journal({ event: 'RECOVERY_LOGIN_BEGIN' });
    await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, h.loadActor('SUP_ALM', 'ALMACEN'), 'SUP_ALM', 'ALMACEN');
    const me = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
    const approver = h.loadMixApprover(); assertSeparateApprover(approver, me.userId);
    journal({ event: 'RECOVERY_LIVE_READBACK_BEGIN' });
    const [session, queues, formula, ptis, batches, areas, existingRacks, order] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/shifts/session/active'), h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(processPage, '/api/extrusion/formulas/' + s.formulaId), h.apiGet(processPage, '/api/extrusion/pti-products?is_active=true'),
      h.apiGet(processPage, '/api/qr/batches?limit=500'), h.apiGet(processPage, '/api/areas'), h.apiGet(processPage, '/api/extrusion/racks'),
      h.apiGet(processPage, '/api/warehouse/consumption-orders/' + encodeURIComponent(proof.orderUuid)) ]);
    check(session?.status === 'ABIERTO' && !session.is_expired && !session.handoff_ready_at && Number(session.supervisor_id || session.supervisor?.id) === me.userId, 'owned live shift required');
    const groups = h.records(queues), machine = groups.find(g => Number(g.machine?.id) === s.extruderId);
    check(machine && !machine.active && !machine.waiting?.length && !machine.paused?.length, 'exact machine must be idle');
    assertNoForeignEligibleRacks(readRows(existingRacks), session.id, s.ptiProductId);
    const pti = h.records(ptis).find(p => Number(p.id) === Number(s.ptiProductId));
    const formulaRef = { formulaId: s.formulaId, formulaCode: s.formulaCode, ptiProductId: s.ptiProductId, color: 'AZUL' };
    const recipe = h.buildRecipe(formula, formulaRef, s.materialIds);
    const receipts = [], stockReadback = [];
    for (const receipt of proof.receipts) {
      const [lotsData, invData] = await Promise.all([
        h.apiGet(stock, '/api/warehouse/inventory/' + receipt.materialId + '/lotes'),
        h.apiGet(stock, '/api/warehouse/inventory?limit=1000&offset=0&material_id=' + receipt.materialId) ]);
      const lots = readRows(lotsData), inventory = readRows(invData);
      check(invData?.offset === 0 && Number(invData.total) === inventory.length, 'complete stock page required');
      assertEmptyStock(receipt.materialId, lots, inventory);
      const matched = lots.filter(l => Number(l.id) === Number(receipt.lotId));
      check(matched.length === 1 && matched[0].is_active === false && Number(matched[0].available_amount) === 0 && Number(matched[0].presentation_quantity) === Number(receipt.quantity) &&
        norm(matched[0].presentation_unit) === 'KG' && norm(matched[0].qr_code?.qr_code || matched[0].qr_code?.industrialCode) === norm(receipt.qrCode) &&
        Number(recipe.items.find(i => i.materialId === Number(receipt.materialId))?.quantity) === Number(receipt.quantity), 'receipt or recipe mismatch');
      receipts.push({ lot: matched[0], materialId: Number(receipt.materialId), quantity: Number(receipt.quantity), qrCode: receipt.qrCode });
      stockReadback.push({ materialId: Number(receipt.materialId), lots, inventory });
    }
    const children = verifyOrder(order, receipts, namespace, true);
    check(s.materialIds.every(id => children[id] === proof.childQrs[id]), 'persisted child QR changed');
    // Process visibility covers EXTRUSION. The ALMACEN batch is proven by the
    // pinned original journal plus each persisted receipt's exact QR and lot.
    check(proof.batches.slice(1).every(b => h.records(batches).filter(x => Number(x.id) === b.batchId && Number(x.quantity) === b.quantity &&
      norm(x.assigned_area?.code) === b.area && String(x.notes) === `[${namespace}] TEST_ONLY RUN-09 ${b.label}` &&
      Array.isArray(x.tokens) && b.codes.every(code => x.tokens.filter(t => t.industrialCode === code).length === 1)).length === 1), 'extrusion batch identity changed');
    const available = await h.apiGet(admin, '/api/qr/identity-requests/available-codes?limit=500&offset=0');
    check(Number.isSafeInteger(Number(available?.total)), 'complete QR listing required');
    const lastPage = Number(available.total) > 500 ? await h.apiGet(admin, '/api/qr/identity-requests/available-codes?limit=500&offset=' + (Number(available.total) - 500)) : available;
    for (const batch of proof.batches.slice(1)) for (const code of batch.codes) {
      const rows = readRows(lastPage).filter(r => Number(r.batch_id) === batch.batchId && r.qr_code === code && norm(r.status) === 'UNASSIGNED');
      check(rows.length === 1 && Number(rows[0].id) > 0 && Number(rows[0].batch_assigned_area_id) ===
        Number(h.records(areas).find(a => norm(a.code) === 'EXTRUSION')?.id), 'unused container or rack QR missing');
    }
    const areasList = h.records(areas);
    check(areasList.some(a => norm(a.code) === 'EXTRUSION' && a.is_active), 'extrusion area unavailable');
    // Reuse the same sealed catalog and empty-stock checks as initial preparation.
    const { bindAlternateRun09 } = require('./run09-alternate-sealed-source.v1.cjs');
    bindAlternateRun09({ chain, executionKey, exclusiveLease: 'RUN-09', live: { machine: machine.machine, queue: machine, formula, pti,
      queueGroups: groups, stock: stockReadback, completeStockReadback: true, completeQueueReadback: true } });
    await industrialGlobalSetup();
    journal({ event: 'RECOVERY_STATE_VERIFIED', orderId: Number(order.id), receiptCount: receipts.length, batchCount: proof.batches.length });
    const plan = { runId: 'RUN-09', fixtureNamespace: namespace, extruderId: s.extruderId, references: { materialIds: s.materialIds } };
    journal({ event: 'RECOVERY_MIX_BEGIN' });
    const mix = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: formulaRef, recipe,
      containerQrCodes: proof.batches[1].codes, approver, actorUserId: me.userId, sessionId: session.id, journal, runId: 'RUN-09', expectedMaterialQrCodes: children });
    const first = mix.rows[0], second = mix.rows[1];
    check(Number(first.container_remaining_quantity_kg) === 250 && Number(second.container_remaining_quantity_kg) === 250, 'split mismatch');
    const live = h.records(await h.apiGet(processPage, '/api/extrusion/queue')).find(g => Number(g.machine?.id) === s.extruderId);
    check(live && !live.active && !live.paused?.length && live.waiting?.length === 2 && live.waiting.every(q => mix.rows.some(r => Number(r.id) === Number(q.id))) && Number(live.waiting[0].id) === Number(first.id), 'activation scope mismatch');
    journal({ event: 'RECOVERY_ACTIVATION_BEGIN', queueId: Number(first.id) });
    await activateQueueThroughUi(processPage, { queue: first, scenario: { extruderId: s.extruderId, source: { formulaId: s.formulaId } }, sessionId: session.id, journal });
    const group = h.records(await h.apiGet(processPage, '/api/extrusion/queue')).find(g => Number(g.machine?.id) === s.extruderId);
    check(Number(group?.active?.id) === Number(first.id) && Number(group.active.container_remaining_quantity_kg) === 250 &&
      (group.waiting || []).length === 1 && Number(group.waiting[0].id) === Number(second.id), 'active queue readback mismatch');
    const racks = proof.batches[2];
    const evidence = { namespace, testOnly: true, transport: 'APPROVED_UI', operation: 'EXTRUSION_MIX', queueId: Number(first.id),
      mixtureQr: first.consumption_order_qr_id, chainSha256: chain.fileSha256, approvalId: mix.approval.approval_id, secondQueueId: Number(second.id) };
    const tokens = racks.codes.map(code => ({ code, id: Number(readRows(lastPage).find(r => r.qr_code === code && Number(r.batch_id) === racks.batchId)?.id) }));
    check(tokens.every(t => t.id > 0), 'rack QR identity missing');
    const binding = { format: 'traceflow-run09-rack-v1', status: 'SOURCE_READBACK_VERIFIED', testOnly: true, executionKey, namespace,
      target: { ...TARGET_IDENTITY, instanceId }, queueId: Number(first.id), shiftSessionId: Number(session.id), extruderId: s.extruderId,
      ptiProductId: s.ptiProductId, ptiCode: s.ptiCode, color: 'AZUL', mixtureQr: first.consumption_order_qr_id,
      batchId: racks.batchId, tokens, sourceEvidenceSha256: contract.hash(evidence) };
    contract.verifySource({ binding, evidence, expectedInstanceId: instanceId });
    await industrialGlobalSetup();
    writeOnce('run09-rack-source.v1.json', evidence); writeOnce('run09-rack-binding.v1.json', binding);
    journal({ event: 'RUN09_SOURCE_VERIFIED', queueId: Number(first.id), batchId: racks.batchId, guards: 60 });
  } finally {
    try { for (const context of contexts) await context.close().catch(() => {}); }
    finally { release(); }
  }
});
