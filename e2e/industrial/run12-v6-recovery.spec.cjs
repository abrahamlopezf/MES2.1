'use strict';
// Continue only the reviewed pre-MIX checkpoint. Never repeat receipts or ODC.
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const setup = require('./industrial-global-setup.v6.cjs');
const v6 = require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
const { resolveMixPlan, check } = require('./run12-13-v6-contract.cjs');
const { assertJournal, REVIEWED_SHA256, hash } = require('./run12-v6-recovery-proof.cjs');
const { readRows, assertEmptyStock } = require('./run09-ui-preconditions.v1.cjs');
const { verifyOrder } = require('./run04-05-odc-ui.v3.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { createQrBatchForMix, createRackThroughVisibleUi, assertQueueMachineEmpty } = require('./run12-13-mix-preparation.v6.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');
const scrap = require('./run12-13-scrap.v6.cjs');
const { API_ORIGIN, UI_ORIGIN } = require('./run12-13-scrap.v6.cjs');
const { TARGET_IDENTITY, assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const norm = value => String(value || '').trim().toUpperCase();
function writeOnce(file, value) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(fs.readFileSync(file).equals(bytes), 'binding write readback failed');
}
function sealJournal(file) {
  const digest = hash(fs.readFileSync(file));
  const fd = fs.openSync(file + '.sha256', 'wx', 0o600);
  try { fs.writeFileSync(fd, digest + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
test('RUN-12 V6 continue verified fulfilled order before MIX', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V6_RECOVERY !== '1', 'Explicit recovery opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_13_V6_REVIEWED === '1' &&
    process.env.TRACEFLOW_RUN12_V6_RECOVERY_REVIEWED === '1', 'reviewed exclusive RUN-12 recovery required');
  h.assertProtectedStore();
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const instanceId = readIndustrialExpectedInstanceId(), chain = v6.readV6({ expectedInstanceId: instanceId });
  const plan = resolveMixPlan(chain, 'RUN-12'), namespace = plan.fixtureNamespace;
  const original = path.join(root, 'run-12-v6.prep.jsonl');
  const recovery = path.join(root, 'run-12-v6.recovery.v1.jsonl');
  const bindingFile = path.join(root, 'run-12-v6.binding.json');
  for (const file of [recovery, recovery + '.sha256', bindingFile, path.join(root, 'run-12-v6.exec.jsonl')])
    check(!fs.existsSync(file), 'prior recovery, binding or execution requires review');
  const rackJournalKey = hash('RUN-12\n' + namespace + '\nPTI racks').slice(0, 24);
  check(!fs.existsSync(path.join(root, 'run-12-qr-api.' + rackJournalKey + '.journal.jsonl')),
    'prior rack batch attempt requires review');
  const raw = h.protectedRead(original, root, 'original RUN-12 journal');
  const proof = assertJournal(raw, h.protectedRead(original + '.sha256', root, 'original journal seal'), {
    namespace, executionKey: plan.executionKey, chainSha256: chain.fileSha256, instanceId,
    materialIds: plan.references.materialIds
  });
  const release = h.acquireWriteLock(), contexts = [];
  let journal;
  try {
    await setup();
    journal = h.createProtectedJournal(recovery, { event: 'RECOVERY_PREFLIGHT', runId: 'RUN-12', namespace,
      instanceId, originalSha256: REVIEWED_SHA256, chainFileSha256: chain.fileSha256, guards: 60 });
    const makePage = async () => {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      contexts.push(context); context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
      return context.newPage();
    };
    const admin = await makePage(), processPage = await makePage(), stock = await makePage();
    const health = await processPage.request.get(API_ORIGIN + '/api/health/test-target', { timeout: 10000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, h.loadActor('SUP_ALM', 'ALMACEN'), 'SUP_ALM', 'ALMACEN');
    const me = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
    const approver = h.loadMixApprover(); assertSeparateApprover(approver, me.userId);
    check(me.userId === Number(proof.pre.supervisorUserId), 'original supervisor required');
    const [session, detail, order, batches] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/shifts/session/active'),
      h.apiGet(processPage, '/api/extrusion/formulas/' + plan.source.formulaId),
      h.apiGet(processPage, '/api/warehouse/consumption-orders/' + encodeURIComponent(proof.orderUuid)),
      h.apiGet(processPage, '/api/qr/batches?limit=500')
    ]);
    check(Number(session?.id) === Number(proof.pre.shiftSessionId) && session?.status === 'ABIERTO' &&
      session.is_expired === false && !session.handoff_ready_at && Number(session.supervisor_id) === me.userId, 'original live shift required');
    await assertQueueMachineEmpty(processPage, plan.extruderId);
    const recipe = h.buildRecipe(detail, plan.source, plan.references.materialIds);
    const receipts = [];
    for (const r of proof.receipts) {
      const [lotsData, inventoryData] = await Promise.all([
        h.apiGet(stock, '/api/warehouse/inventory/' + r.materialId + '/lotes'),
        h.apiGet(stock, '/api/warehouse/inventory?limit=1000&offset=0&material_id=' + r.materialId)
      ]);
      const lots = readRows(lotsData), inventory = readRows(inventoryData);
      check(inventoryData?.offset === 0 && Number(inventoryData.total) === inventory.length, 'complete inventory required');
      assertEmptyStock(r.materialId, lots, inventory);
      const matches = lots.filter(l => Number(l.id) === Number(r.lotId));
      check(matches.length === 1 && matches[0].is_active === false && Number(matches[0].available_amount) === 0 &&
        Number(matches[0].presentation_quantity) === Number(r.quantity) && norm(matches[0].presentation_unit) === 'KG' &&
        norm(matches[0].qr_code?.qr_code || matches[0].qr_code?.industrialCode) === norm(r.qrCode) &&
        recipe.items.find(i => i.materialId === Number(r.materialId))?.quantity === Number(r.quantity), 'receipt or recipe changed');
      receipts.push({ lot: matches[0], materialId: Number(r.materialId), quantity: Number(r.quantity), qrCode: r.qrCode });
    }
    const children = verifyOrder(order, receipts, namespace, true);
    check(plan.references.materialIds.every(id => children[id] === proof.childQrs[id]), 'fulfilled child QRs changed');
    const mixBatch = proof.batches[1];
    check(!h.records(batches).some(b => b.notes === `[${namespace}] TEST_ONLY RUN-12 PTI racks`),
      'prior rack batch requires review');
    check(h.records(batches).filter(b => Number(b.id) === Number(mixBatch.batchId) &&
      Number(b.quantity) === 1 && norm(b.assigned_area?.code) === 'EXTRUSION' &&
      b.notes === `[${namespace}] TEST_ONLY RUN-12 mix container` &&
      Array.isArray(b.tokens) && b.tokens.filter(t => t.industrialCode === mixBatch.codes[0]).length === 1).length === 1,
    'original mix batch changed');
    const available = await h.apiGet(admin, '/api/qr/identity-requests/available-codes?limit=500&offset=0');
    check(Number.isSafeInteger(Number(available?.total)), 'available QR listing invalid');
    const page = Number(available.total) > 500
      ? await h.apiGet(admin, '/api/qr/identity-requests/available-codes?limit=500&offset=' + (Number(available.total) - 500)) : available;
    check(readRows(page).filter(r => Number(r.batch_id) === Number(mixBatch.batchId) &&
      r.qr_code === mixBatch.codes[0] && norm(r.status) === 'UNASSIGNED').length === 1, 'mix QR no longer virgin');
    await setup();
    journal({ event: 'RECOVERY_LIVE_STATE_VERIFIED', orderUuid: proof.orderUuid, receipts: 6, batchId: mixBatch.batchId });
    journal({ event: 'RECOVERY_MIX_BEGIN' });
    const mix = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: plan.source, recipe,
      containerQr: mixBatch.codes[0], expectedMaterialQrCodes: children, approver, actorUserId: me.userId,
      sessionId: Number(session.id), journal, runId: 'RUN-12' });
    const active = await activatePreparedQueueThroughUi(processPage, { runId: 'RUN-12', queue: mix.row,
      extruderId: plan.extruderId, formulaId: plan.source.formulaId, sessionId: session.id, journal });
    const balance = await h.apiGet(processPage, '/api/extrusion/mass-balance/' + encodeURIComponent(mixBatch.codes[0]));
    check(active.status === 'ACTIVA' && Number(balance.batch_size_kg) === 500 &&
      Number(balance.remaining_mixture_kg) === 500 && Number(balance.good_output_kg) === 0 &&
      Number(balance.total_scrap_kg) === 0, 'active untouched 500 kg mix required');
    const rackBatch = await createQrBatchForMix(admin, processPage, { runId: 'RUN-12', area: 'EXTRUSION',
      quantity: 1, namespace, label: 'PTI racks', journal });
    await processPage.goto(UI_ORIGIN + '/extrusion/rack-ingress', { waitUntil: 'domcontentloaded' });
    const rack = await createRackThroughVisibleUi(processPage, { qrCode: rackBatch.tokens[0].code, namespace, journal });
    const trace = await h.apiGet(processPage, '/api/traceability/scan/' + encodeURIComponent(mixBatch.codes[0]));
    const prepared = { runId: 'RUN-12', namespace, executionKey: plan.executionKey,
      target: { ...TARGET_IDENTITY, instanceId }, chainFileSha256: chain.fileSha256,
      shiftSessionId: Number(session.id), shiftCode: session.shift_code, supervisorUserId: me.userId,
      extruderId: plan.extruderId, formulaId: plan.source.formulaId, ptiProductId: plan.source.ptiProductId,
      queueId: Number(active.id), mixtureQr: mixBatch.codes[0], containerTraceableId: Number(trace?.traceable_item?.id),
      preparationId: Number(active.process_preparation_id || trace?.traceable_item?.metadata?.preparation_id),
      rackQrCodes: [rackBatch.tokens[0].code], rackIds: [Number(rack.id)], initialKg: 500, remainingKg: 500,
      productionEntryIds: [], approval: {
        actorUserId: Number(mix.approval.actor_user_id), approverUserId: Number(mix.approval.approver_user_id),
        approverRole: String(mix.approval.approver_role_code), approvalId: String(mix.approval.approval_id),
        approvedAt: String(mix.approval.approved_at)
      } };
    const binding = scrap.sealPreparedBinding(prepared, chain, instanceId);
    await setup();
    writeOnce(bindingFile, binding);
    journal({ event: 'RECOVERY_BINDING_SEALED', queueId: binding.queueId, rackId: binding.rackId, guards: 60 });
    sealJournal(recovery);
  } catch (error) {
    if (journal) {
      journal({ event: 'RECOVERY_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED' });
      try { await setup(); journal({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 }); }
      catch (gateError) { journal({ event: 'POST_GATE_FAILED', code: gateError.code || 'FAILED' }); }
      if (!fs.existsSync(recovery + '.sha256')) sealJournal(recovery);
    }
    throw error;
  } finally {
    try { for (const context of contexts) await context.close().catch(() => {}); } finally { release(); }
  }
});
