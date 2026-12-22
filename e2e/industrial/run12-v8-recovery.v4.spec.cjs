'use strict';

// Continues the sealed V3 journal after its pre-dispatch activation guard.
// It never repeats receipts, ODC fulfillment, QR batches, or the persisted mix.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const mix = require('./run12-13-mix-preparation.v6.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const prepProof = require('./run12-v8-recovery-contract.v2.cjs');
const v3ProofContract = require('./run12-v8-recovery-contract.v3.cjs');
const recovery = require('./run12-v8-recovery-contract.v4.cjs');
const { createRecoveryBinding } = require('./run12-v8-recovery-binding.v4.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');
const activationContract = require('./run07-queue-activation-ui.v1.cjs');
const executionContract = require('./run12-v8-execution-contract.v2.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const CONFIG = Object.freeze({
  journal: 'run-12-v8.recovery.v4.jsonl',
  binding: 'run-12-v8.binding.v3.json',
  v2: 'run-12-v8.recovery.v2.jsonl',
  v3: 'run-12-v8.recovery.v3.jsonl',
  prep: 'run-12-v6.prep.jsonl',
  recoveryV1: 'run-12-v6.recovery.v1.jsonl',
});

function check(ok, message, code = 'RUN12_V8_RECOVERY_V4_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 recovery continuation blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function norm(value) { return String(value || '').trim().toUpperCase(); }
function rows(value) { return h.records(value); }
function readProtectedBytes(file, root, label) {
  h.protectedRead(file, root, label);
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
    `${label} is not a regular file in the protected store`);
  return fs.readFileSync(file);
}
function writeOnce(file, value, root) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const stat = fs.lstatSync(file);
  check(path.dirname(fs.realpathSync(file)) === root && stat.isFile() && !stat.isSymbolicLink() &&
    fs.readFileSync(file).equals(bytes), 'protected binding write-once readback failed');
}
function sealJournal(file, root) {
  const digest = sha256(fs.readFileSync(file));
  const sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(sidecar)) === root && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'protected continuation journal seal readback failed');
  return digest;
}
function assertNewArtifactsAbsent(root) {
  for (const name of [CONFIG.journal, `${CONFIG.journal}.sha256`, CONFIG.binding,
    'run-12-v8.binding.v2.json', 'run-12-v8.execution.v2.jsonl', 'run-12-v8.execution.v2.jsonl.sha256',
    'run-12-v8.execution.v3.jsonl', 'run-12-v8.execution.v3.jsonl.sha256']) {
    check(!fs.existsSync(path.join(root, name)), `continuation output already exists (${name}), refusing to retry`);
  }
}
function assertBatchReadbacks(batchRows, areaRows, expected) {
  const activeAreas = rows(areaRows).filter(area => norm(area.code) === 'EXTRUSION' && area.is_active === true);
  check(activeAreas.length === 1 && Number(activeAreas[0].id) > 0, 'EXTRUSION area readback is missing or ambiguous');
  const batches = rows(batchRows);
  for (const item of [
    { id: 22, code: expected.containerQr, label: 'mix container' },
    { id: 23, code: expected.rackQr, label: 'PTI racks' },
  ]) {
    const matches = batches.filter(batch => Number(batch.id) === item.id);
    check(matches.length === 1 && Number(matches[0].quantity) === 1 &&
      String(matches[0].notes || '') === `[${expected.namespace}] TEST_ONLY RUN-12 ${item.label}` &&
      Number(matches[0].assigned_area?.id) === Number(activeAreas[0].id) &&
      norm(matches[0].assigned_area?.code) === 'EXTRUSION', `recorded QR batch ${item.id} differs from the sealed V2 event`);
  }
}
async function installContinuationWriteGuard(context, blocked, state) {
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== API) return route.continue();
    const method = request.method().toUpperCase(), pathname = url.pathname.toLowerCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.continue();
    if (method === 'POST' && pathname === '/api/auth/login') return route.continue();
    let payload;
    try { payload = request.postDataJSON(); } catch { payload = null; }
    if (method === 'POST' && pathname === '/api/extrusion/queue/switch' && state.stage === 'ACTIVATION') {
      const keys = payload && Object.keys(payload).sort();
      const exact = keys?.join(',') === 'queue_id,scrap_items,shift_code' &&
        Number(payload.queue_id) === Number(state.queue.id) && Array.isArray(payload.scrap_items) &&
        payload.scrap_items.length === 0 && payload.shift_code === state.session.shift_code;
      if (exact && state.activationRequests === 0) {
        state.activationRequests += 1;
        state.append({ event: 'QUEUE_SWITCH_PAYLOAD_VERIFIED', queueId: Number(state.queue.id),
          shiftCode: String(payload.shift_code), scrapItemCount: 0 });
        return route.continue();
      }
    }
    if (method === 'POST' && pathname === '/api/extrusion/racks' && state.stage === 'RACK') {
      const keys = payload && Object.keys(payload).sort();
      const exact = keys && keys.every(key => ['virgin_qr_code', 'max_capacity'].includes(key)) &&
        norm(payload.virgin_qr_code) === norm(state.rackQr) && Number(payload.max_capacity) === 100;
      if (exact && state.rackRequests === 0) {
        state.rackRequests += 1;
        state.append({ event: 'RACK_CREATE_PAYLOAD_VERIFIED', qrCode: state.rackQr, maxCapacityPieces: 100 });
        return route.continue();
      }
    }
    blocked.push({ method, pathname });
    if (typeof state.append === 'function') state.append({ event: 'V4_WRITE_BLOCKED_NO_DISPATCH', method, pathname });
    return route.abort('blockedbyclient');
  });
}

test('RUN-12 V8 safely continues the sealed V3 queue without repeating its mix or QR setup', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_RECOVERY_V4 !== '1', 'Explicit V8 V3 continuation opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_V8_RECOVERY_V4_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'exclusive RUN-12 lease, reviewed continuation, and incoming supervisor identity are required');
  h.assertProtectedStore();
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId });
  const operationKey = 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894';
  const plan = v8.resolveRunPlan(chain, 'RUN-12', operationKey);
  const store = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  assertNewArtifactsAbsent(store);

  const v2Bytes = readProtectedBytes(path.join(store, CONFIG.v2), store, 'immutable V2 QR-preparation journal');
  const v2 = v3ProofContract.verifyV2NoMixDispatch({ raw: v2Bytes,
    sidecar: h.protectedRead(path.join(store, `${CONFIG.v2}.sha256`), store, 'V2 journal seal'),
    expected: { namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      instanceId: expectedInstanceId, odcUuid: prepProof.ODC_UUID } });
  const prior = prepProof.verifyPreviousJournals({
    prepBytes: readProtectedBytes(path.join(store, CONFIG.prep), store, 'immutable original V6 preparation journal'),
    prepSeal: h.protectedRead(path.join(store, `${CONFIG.prep}.sha256`), store, 'V6 preparation seal'),
    recoveryV1Bytes: readProtectedBytes(path.join(store, CONFIG.recoveryV1), store, 'immutable V1 recovery journal'),
    recoveryV1Seal: h.protectedRead(path.join(store, `${CONFIG.recoveryV1}.sha256`), store, 'V1 recovery seal'),
    expectedV6ChainSha256: chain.parent.fileSha256, expectedInstanceId,
    expectedMaterialIds: plan.references.materialIds,
  });
  const v3Bytes = readProtectedBytes(path.join(store, CONFIG.v3), store, 'immutable V3 continuation journal');
  const expectedProof = { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
    v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
    catalogNamespace: plan.catalogNamespace, originalPrepSha256: prior.prepSha256,
    recoveryV1Sha256: prior.recoveryV1Sha256, odcUuid: prior.odcUuid, extruderId: Number(plan.extruderId),
    formulaId: Number(plan.source.formulaId), formulaCode: plan.source.formulaCode,
    ptiProductId: Number(plan.source.ptiProductId) };
  const previous = recovery.verifyV3Journal({ raw: v3Bytes,
    sidecar: h.protectedRead(path.join(store, `${CONFIG.v3}.sha256`), store, 'V3 immutable journal seal'),
    expected: expectedProof });
  const ingredients = chain.document.catalog.materials.map(row => ({ materialId: Number(row.materialId),
    quantity: Number(row.quantity), percentage: Number(row.percentage), unit: row.unit }));
  prepProof.assertRecipeMatchesJournal({ ingredients, prior });

  const release = h.acquireWriteLock();
  const contexts = [];
  const blockedWrites = [];
  const state = { stage: 'PREFLIGHT', queue: null, session: null, rackQr: previous.qr.rackQr,
    activationRequests: 0, rackRequests: 0, append: null };
  let journal;
  const eventRows = [];
  const append = event => {
    check(event?.operation !== 'MIX' && event?.operation !== 'QR_BATCH' &&
      !['ODC_FULFILLMENT', 'MATERIAL_RECEIPT'].includes(event?.operation),
    'this continuation is prohibited from repeating source receipts, ODC fulfillment, mix, or QR setup');
    eventRows.push(event);
    journal(event);
  };
  state.append = append;
  const makeContext = async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    contexts.push(context);
    context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    await installContinuationWriteGuard(context, blockedWrites, state);
    return context;
  };
  try {
    await setupV8();
    const processPage = await (await makeContext()).newPage();
    const warehousePage = await (await makeContext()).newPage();
    const health = await processPage.request.get(`${API}/api/health/test-target`, { timeout: 10000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), expectedInstanceId);
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(warehousePage, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    const actor = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION',
      ['extrusion.formulas.manage', 'qr.read']);
    const warehouseActor = h.assertAuthMe(await h.apiGet(warehousePage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    assertWarehouseIndustrialQrActor(await h.apiGet(warehousePage, '/api/auth/me'));
    check(actor.userId === previous.actorUserId && actor.userId !== warehouseActor.userId,
      'the incoming supervisor must match V3 and remain distinct from the warehouse QR reader');
    const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
    check(ownsActiveSession(session, actor.userId) && Number(session.id) === previous.shiftSessionId &&
      session.status === 'ABIERTO' && typeof session.shift_code === 'string',
    'the V3-bound incoming shift must still be open and owned by the same supervisor');
    state.session = session;

    const order = await h.apiGet(processPage,
      `/api/warehouse/consumption-orders/${encodeURIComponent(prior.odcUuid)}`);
    const childTraces = await Promise.all(prior.receipts.map(row =>
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(row.childQr)}`)));
    const fulfilled = recovery.assertFulfilledOrderAfterMix({ order, ingredients, prior,
      children: previous.live.childQrs, traceReadbacks: childTraces });
    const formulaDetail = await h.apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(plan.source.formulaId)}`);
    recovery.assertLiveFormulaAfterMix({ detail: formulaDetail,
      expected: { formulaId: plan.source.formulaId, formulaCode: plan.source.formulaCode }, ingredients });
    const groups = rows(await h.apiGet(processPage, '/api/extrusion/queue'));
    const waiting = recovery.assertSingleWaitingQueue(groups, { extruderId: Number(plan.extruderId), queueId: previous.queueId,
      formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      shiftSessionId: previous.shiftSessionId, containerQr: previous.qr.containerQr });
    const expectedQueue = waiting.row;
    check(Number(expectedQueue.process_preparation_id) > 0 && Array.isArray(expectedQueue.allowed_actions) &&
      expectedQueue.allowed_actions.includes('SWITCH_QUEUE') && expectedQueue.actionContract?.verified === true &&
      expectedQueue.actionContract?.route === 'POST /queue/switch',
    'backend queue policy does not currently authorize activation of this waiting preparation');
    state.queue = expectedQueue;
    const [balance, mixTrace, batchRows, areas, availableQr, rackRows] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(previous.qr.containerQr)}`),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(previous.qr.containerQr)}`),
      h.apiGet(processPage, '/api/qr/batches?limit=500'),
      h.apiGet(processPage, '/api/areas'),
      h.apiGet(warehousePage, '/api/qr/identity-requests/available-codes?limit=500&offset=0'),
      h.apiGet(processPage, '/api/extrusion/racks'),
    ]);
    assertBatchReadbacks(batchRows, areas, { namespace: plan.fixtureNamespace,
      containerQr: previous.qr.containerQr, rackQr: previous.qr.rackQr });
    const rackCodes = rows(availableQr).filter(row => Number(row.batch_id) === 23 &&
      norm(row.qr_code) === norm(previous.qr.rackQr) && norm(row.status) === 'UNASSIGNED' && row.is_active === true);
    check(rackCodes.length === 1 && !rows(rackRows).some(row => norm(row.qr_code) === norm(previous.qr.rackQr)),
      'the recorded empty rack QR must remain active, unassigned, and unused by any rack');
    recovery.assertMixBefore({ queue: expectedQueue, balance, trace: mixTrace,
      expected: { queueId: previous.queueId, containerQr: previous.qr.containerQr } });
    recovery.assertPreparedMixGenealogy({ trace: mixTrace, children: fulfilled.children,
      ingredients, outputKg: Number(balance.batch_size_kg) });
    const mixParents = mixTrace.traceability_links.parents;

    await setupV8();
    const recoveryFile = path.join(store, CONFIG.journal);
    journal = h.createProtectedJournal(recoveryFile, { event: 'RECOVERY_V4_PREFLIGHT', runId: 'RUN-12',
      namespace: plan.fixtureNamespace, executionKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      previousRecoveryV2Sha256: v2.sha256, previousRecoveryV3Sha256: previous.sha256,
      queueId: Number(expectedQueue.id), formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      actorUserId: actor.userId, shiftSessionId: Number(session.id), guards: 60 });
    eventRows.push({ event: 'RECOVERY_V4_PREFLIGHT' });
    append({ event: 'RECOVERY_V4_LIVE_STATE_VERIFIED', queueId: Number(expectedQueue.id), status: expectedQueue.status,
      remainingKg: Number(balance.remaining_mixture_kg), genealogyParents: mixParents.length,
      rackQr: previous.qr.rackQr, rackUnassigned: true, shiftCode: String(session.shift_code), guards: 60 });

    state.stage = 'ACTIVATION';
    const activated = await activatePreparedQueueThroughUi(processPage, { runId: 'RUN-12', queue: expectedQueue,
      extruderId: plan.extruderId, formulaId: plan.source.formulaId, sessionId: session.id,
      journal: event => append({ ...event, runId: 'RUN-12' }) });
    const [afterGroups, activatedTrace, afterBalance] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(previous.qr.containerQr)}`),
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(previous.qr.containerQr)}`),
    ]);
    const activatedEvent = activationContract.assertAfter(rows(afterGroups), expectedQueue,
      { extruderId: Number(plan.extruderId), source: { formulaId: Number(plan.source.formulaId) } },
      Number(session.id), activatedTrace);
    check(Number(activated.id) === Number(expectedQueue.id) &&
      Number(afterBalance.batch_size_kg) === 500 && Number(afterBalance.remaining_mixture_kg) === 500 &&
      Number(afterBalance.good_output_kg) === 0 && Number(afterBalance.total_scrap_kg) === 0 &&
      Number(afterBalance.production_entries?.length || 0) === 0 && Number(afterBalance.scrap_logs?.length || 0) === 0 &&
      state.activationRequests === 1,
    'exactly one authorized activation must persist while retaining the full 500 kg balance');
    append({ event: 'RECOVERY_V4_ACTIVATION_PERSISTED', queueId: Number(activated.id), status: activated.status,
      activationTraceEventId: activatedEvent.eventId, remainingKg: Number(afterBalance.remaining_mixture_kg),
      requestCount: state.activationRequests });

    state.stage = 'RACK';
    await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const rack = await mix.createRackThroughVisibleUi(processPage, { qrCode: previous.qr.rackQr,
      namespace: plan.fixtureNamespace, journal: event => append({ ...event, runId: 'RUN-12' }) });
    const rackTrace = await h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(previous.qr.rackQr)}`);
    check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
      norm(rackTrace?.scanned_code) === norm(previous.qr.rackQr) && state.rackRequests === 1,
    'the existing 100-piece rack QR must produce exactly one empty TEST_ONLY rack and trace readback');
    append({ event: 'RECOVERY_V4_RACK_PERSISTED', rackId: Number(rack.id), rackCode: rack.rack_code,
      qrCode: rack.qr_code, maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity),
      requestCount: state.rackRequests });

    await setupV8();
    const activationReadbacks = eventRows.filter(event => event.event === 'QUEUE_ACTIVATION_READBACK_VERIFIED' &&
      event.operation === 'QUEUE_ACTIVATION' && Number(event.queueId) === Number(expectedQueue.id));
    const rackDispatches = eventRows.filter(event => event.event === 'UI_WRITE_DISPATCH_ARMED' &&
      event.operation === 'RACK_CREATE');
    const rackReadbacks = eventRows.filter(event => event.event === 'PERSISTED_READBACK_VERIFIED' &&
      event.operation === 'RACK_CREATE');
    check(blockedWrites.length === 0 && activationReadbacks.length === 1 &&
      rackDispatches.length === 1 && rackReadbacks.length === 1,
    'the visible write helpers must prove one activation and one rack request with exact persisted readbacks');
    const binding = createRecoveryBinding({ plan, chain, v3Proof: previous, v2, prior, expectedInstanceId,
      session, actorUserId: actor.userId, queue: activated, approval: previous.approval,
      containerQr: previous.qr.containerQr, trace: mixTrace, rack });
    writeOnce(path.join(store, CONFIG.binding), binding, store);
    append({ event: 'RECOVERY_V4_BINDING_SEALED', queueId: Number(binding.queueId), rackId: Number(binding.rackId),
      bindingSha256: binding.artifactSeal.payloadSha256, guards: 60 });
    append({ event: 'V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
      v8ChainSha256: chain.fileSha256, activationReadbackCount: activationReadbacks.length,
      rackDispatchCount: rackDispatches.length, rackReadbackCount: rackReadbacks.length });
    const finalSha = sealJournal(recoveryFile, store);
    check(/^[a-f0-9]{64}$/.test(finalSha), 'final protected V4 journal SHA-256 is invalid');
  } catch (error) {
    if (journal) {
      try { journal({ event: 'RECOVERY_V4_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED',
        activationRequests: state.activationRequests, rackRequests: state.rackRequests,
        blockedWrites: blockedWrites.map(({ method, pathname }) => ({ method, pathname })) }); } catch {}
      try { await setupV8(); journal({ event: 'V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
        v8ChainSha256: chain.fileSha256, activationRequests: state.activationRequests,
        rackRequests: state.rackRequests }); }
      catch (gateError) { try { journal({ event: 'V4_POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {} }
      const recoveryFile = path.join(store, CONFIG.journal);
      if (fs.existsSync(recoveryFile) && !fs.existsSync(`${recoveryFile}.sha256`)) {
        try { sealJournal(recoveryFile, store); } catch {}
      }
    }
    throw error;
  } finally {
    try { for (const context of contexts) await context.close().catch(() => {}); }
    finally { release(); }
  }
});
