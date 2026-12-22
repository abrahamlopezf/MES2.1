'use strict';

// Continues from the sealed V4 activation. It creates only the existing TEST_ONLY rack QR,
// then binds the recovery evidence. It never repeats the queue activation or mix.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const mix = require('./run12-13-mix-preparation.v6.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const prepProof = require('./run12-v8-recovery-contract.v2.cjs');
const v2Contract = require('./run12-v8-recovery-contract.v3.cjs');
const v3Contract = require('./run12-v8-recovery-contract.v4.cjs');
const recovery = require('./run12-v8-recovery-contract.v5.cjs');
const { createRecoveryBinding } = require('./run12-v8-recovery-binding.v4.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');
const { assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const activationContract = require('./run07-queue-activation-ui.v1.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const NAMES = Object.freeze({
  journal: 'run-12-v8.recovery.v5.jsonl', binding: 'run-12-v8.binding.v3.json',
  v2: 'run-12-v8.recovery.v2.jsonl', v3: 'run-12-v8.recovery.v3.jsonl', v4: 'run-12-v8.recovery.v4.jsonl',
  prep: 'run-12-v6.prep.jsonl', recoveryV1: 'run-12-v6.recovery.v1.jsonl',
});

function check(ok, message, code = 'RUN12_V8_RECOVERY_V5_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 active-state continuation blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function norm(value) { return String(value || '').trim().toUpperCase(); }
function rows(value) { return h.records(value); }
function readProtectedBytes(file, root, label) {
  h.protectedRead(file, root, label);
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
    `${label} is not a regular file inside the protected store`);
  return fs.readFileSync(file);
}
function writeOnce(file, value, root) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const stat = fs.lstatSync(file);
  check(path.dirname(fs.realpathSync(file)) === root && stat.isFile() && !stat.isSymbolicLink() &&
    fs.readFileSync(file).equals(bytes), 'write-once binding is not preserved in protected storage');
}
function sealJournal(file, root) {
  const digest = sha256(fs.readFileSync(file)), sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(sidecar)) === root && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'protected V5 journal seal readback failed');
  return digest;
}
function assertAbsent(root) {
  for (const name of [NAMES.journal, `${NAMES.journal}.sha256`, NAMES.binding,
    'run-12-v8.execution.v2.jsonl', 'run-12-v8.execution.v3.jsonl']) {
    check(!fs.existsSync(path.join(root, name)), `a V5 continuation or execution artifact already exists (${name})`);
  }
}
function assertBatchReadbacks(batchRows, areaRows, expected) {
  const areas = rows(areaRows).filter(row => norm(row.code) === 'EXTRUSION' && row.is_active === true);
  check(areas.length === 1, 'active EXTRUSION area readback is missing or ambiguous');
  for (const batchProof of [
    { id: 22, qr: expected.containerQr, label: 'mix container' },
    { id: 23, qr: expected.rackQr, label: 'PTI racks' },
  ]) {
    const matches = rows(batchRows).filter(row => Number(row.id) === batchProof.id);
    check(matches.length === 1 && Number(matches[0].quantity) === 1 &&
      String(matches[0].notes || '') === `[${expected.namespace}] TEST_ONLY RUN-12 ${batchProof.label}` &&
      Number(matches[0].assigned_area?.id) === Number(areas[0].id) &&
      norm(matches[0].assigned_area?.code) === 'EXTRUSION', `QR batch ${batchProof.id} differs from its recorded V2 identity`);
  }
}
function assertOrderAndChildIdentity({ order, prior, ingredients, children, traceReadbacks }) {
  const childProof = v3Contract.assertFulfilledOrderAfterMix({ order, prior, ingredients, children, traceReadbacks });
  return childProof;
}
async function installNoUnexpectedWrites(context, blocked, state) {
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== API) return route.continue();
    const method = request.method().toUpperCase(), pathname = url.pathname.toLowerCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.continue();
    if (method === 'POST' && pathname === '/api/auth/login') return route.continue();
    let body = null;
    try { body = request.postDataJSON(); } catch {}
    // The visible helper also validates this route and enforces exactly one request.
    if (method === 'POST' && pathname === '/api/extrusion/racks' && state.stage === 'RACK') {
      const keys = body && Object.keys(body).sort();
      if (keys && keys.every(key => ['virgin_qr_code', 'max_capacity'].includes(key)) &&
          norm(body.virgin_qr_code) === norm(state.rackQr) && Number(body.max_capacity) === 100) {
        state.contextRackRequests += 1;
        if (state.contextRackRequests === 1) return route.continue();
      }
    }
    blocked.push({ method, pathname });
    state.append?.({ event: 'V5_WRITE_BLOCKED_NO_DISPATCH', method, pathname });
    return route.abort('blockedbyclient');
  });
}

test('RUN-12 V8 continues from its sealed active queue without repeating activation or mix', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_RECOVERY_V5 !== '1', 'Explicit V8 V4 active-state continuation opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_V8_RECOVERY_V5_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'exclusive RUN-12 lease, reviewed active-state continuation, and incoming supervisor identity are required');
  h.assertProtectedStore();
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId });
  const plan = v8.resolveRunPlan(chain, 'RUN-12', 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894');
  const store = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  assertAbsent(store);

  const v2 = v2Contract.verifyV2NoMixDispatch({
    raw: readProtectedBytes(path.join(store, NAMES.v2), store, 'immutable V2 QR setup journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v2}.sha256`), store, 'V2 QR setup seal'),
    expected: { namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      instanceId: expectedInstanceId, odcUuid: prepProof.ODC_UUID },
  });
  const prior = prepProof.verifyPreviousJournals({
    prepBytes: readProtectedBytes(path.join(store, NAMES.prep), store, 'immutable V6 source journal'),
    prepSeal: h.protectedRead(path.join(store, `${NAMES.prep}.sha256`), store, 'V6 source seal'),
    recoveryV1Bytes: readProtectedBytes(path.join(store, NAMES.recoveryV1), store, 'immutable V1 recovery journal'),
    recoveryV1Seal: h.protectedRead(path.join(store, `${NAMES.recoveryV1}.sha256`), store, 'V1 recovery seal'),
    expectedV6ChainSha256: chain.parent.fileSha256, expectedInstanceId,
    expectedMaterialIds: plan.references.materialIds,
  });
  const ingredients = chain.document.catalog.materials.map(row => ({ materialId: Number(row.materialId),
    quantity: Number(row.quantity), percentage: Number(row.percentage), unit: row.unit }));
  prepProof.assertRecipeMatchesJournal({ ingredients, prior });
  const v3Expected = { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
    v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
    catalogNamespace: plan.catalogNamespace, originalPrepSha256: prior.prepSha256,
    recoveryV1Sha256: prior.recoveryV1Sha256, odcUuid: prior.odcUuid, extruderId: Number(plan.extruderId),
    formulaId: Number(plan.source.formulaId), formulaCode: plan.source.formulaCode,
    ptiProductId: Number(plan.source.ptiProductId) };
  const v3 = v3Contract.verifyV3Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v3), store, 'immutable V3 mix journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v3}.sha256`), store, 'V3 mix seal'), expected: v3Expected,
  });
  const v4Expected = { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
    v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
    catalogNamespace: plan.catalogNamespace, v2Sha256: v2.sha256, extruderId: Number(plan.extruderId),
    formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
    actorUserId: v3.actorUserId, shiftSessionId: v3.shiftSessionId, containerQr: v3.qr.containerQr };
  const v4 = recovery.verifyV4Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v4), store, 'immutable V4 activation journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v4}.sha256`), store, 'V4 activation seal'), expected: v4Expected,
  });

  const release = h.acquireWriteLock();
  const contexts = [];
  const blockedWrites = [];
  const state = { stage: 'PREFLIGHT', rackQr: v3.qr.rackQr, contextRackRequests: 0, append: null };
  let journal;
  let events = [];
  const append = event => {
    check(!['MIX', 'QUEUE_ACTIVATION', 'QR_BATCH', 'ODC_FULFILLMENT', 'MATERIAL_RECEIPT'].includes(
      String(event?.operation || '').toUpperCase()), 'V5 is prohibited from repeating mix, activation, ODC, receipt, or QR setup');
    events.push(event);
    journal(event);
  };
  state.append = append;
  const makeContext = async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    contexts.push(context); context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    await installNoUnexpectedWrites(context, blockedWrites, state);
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
    check(actor.userId === v4.actorUserId && actor.userId === v3.actorUserId && actor.userId !== warehouseActor.userId,
      'the same distinct supervisor and warehouse reader identities must be retained');
    const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
    check(ownsActiveSession(session, actor.userId) && Number(session.id) === v4.shiftSessionId &&
      session.status === 'ABIERTO' && typeof session.shift_code === 'string',
    'the V4-bound incoming shift must remain open and owned by the same supervisor');

    const order = await h.apiGet(processPage,
      `/api/warehouse/consumption-orders/${encodeURIComponent(prior.odcUuid)}`);
    const childTraces = await Promise.all(prior.receipts.map(receipt =>
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(receipt.childQr)}`)));
    const childProof = assertOrderAndChildIdentity({ order, prior, ingredients,
      children: v3.live.childQrs, traceReadbacks: childTraces });
    const formulaDetail = await h.apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(plan.source.formulaId)}`);
    v3Contract.assertLiveFormulaAfterMix({ detail: formulaDetail,
      expected: { formulaId: plan.source.formulaId, formulaCode: plan.source.formulaCode }, ingredients });
    const queueGroups = rows(await h.apiGet(processPage, '/api/extrusion/queue'));
    const activeProof = recovery.assertSingleActiveQueue(queueGroups, { extruderId: Number(plan.extruderId),
      queueId: v4.queueId, formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      shiftSessionId: v4.shiftSessionId, containerQr: v3.qr.containerQr });
    const queue = activeProof.row;
    const [balance, mixTrace, batches, areas, available, racks] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(v3.qr.containerQr)}`),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(v3.qr.containerQr)}`),
      h.apiGet(processPage, '/api/qr/batches?limit=500'), h.apiGet(processPage, '/api/areas'),
      h.apiGet(warehousePage, '/api/qr/identity-requests/available-codes?limit=500&offset=0'),
      h.apiGet(processPage, '/api/extrusion/racks'),
    ]);
    recovery.assertActiveMixBalance({ queue, balance, expected: { queueId: v4.queueId } });
    activationContract.assertAfter(queueGroups, queue,
      { extruderId: Number(plan.extruderId), source: { formulaId: Number(plan.source.formulaId) } },
      Number(session.id), mixTrace);
    v3Contract.assertPreparedMixGenealogy({ trace: mixTrace, children: childProof.children,
      ingredients, outputKg: Number(balance.batch_size_kg) });
    assertBatchReadbacks(batches, areas, { namespace: plan.fixtureNamespace,
      containerQr: v3.qr.containerQr, rackQr: v3.qr.rackQr });
    const availableRack = rows(available).filter(row => Number(row.batch_id) === 23 &&
      norm(row.qr_code) === norm(v3.qr.rackQr) && norm(row.status) === 'UNASSIGNED' && row.is_active === true);
    check(availableRack.length === 1 && !rows(racks).some(row => norm(row.qr_code) === norm(v3.qr.rackQr)),
      'the V3 rack QR remains active and unassigned with no rack record yet');

    await setupV8();
    const recoveryFile = path.join(store, NAMES.journal);
    journal = h.createProtectedJournal(recoveryFile, { event: 'RECOVERY_V5_PREFLIGHT', runId: 'RUN-12',
      namespace: plan.fixtureNamespace, executionKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      target: { ...TARGET_IDENTITY, instanceId: expectedInstanceId },
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      previousRecoveryV2Sha256: v2.sha256, previousRecoveryV3Sha256: v3.sha256,
      previousRecoveryV4Sha256: v4.sha256, queueId: Number(queue.id), formulaId: Number(plan.source.formulaId),
      ptiProductId: Number(plan.source.ptiProductId), activationTraceEventId: v4.activationEventId,
      actorUserId: actor.userId, shiftSessionId: Number(session.id), guards: 60 });
    events.push({ event: 'RECOVERY_V5_PREFLIGHT' });
    append({ event: 'RECOVERY_V5_ACTIVE_STATE_VERIFIED', queueId: Number(queue.id), status: queue.status,
      remainingKg: Number(balance.remaining_mixture_kg), productionEntries: balance.production_entries.length,
      scrapLogs: balance.scrap_logs.length, activationTraceEventId: v4.activationEventId,
      childTraceCount: childProof.traceableChildCount, rackQr: v3.qr.rackQr, rackUnassigned: true, guards: 60 });

    state.stage = 'RACK';
    await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const rack = await mix.createRackThroughVisibleUi(processPage, { qrCode: v3.qr.rackQr,
      namespace: plan.fixtureNamespace, journal: event => append({ ...event, runId: 'RUN-12' }) });
    const rackTrace = await h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(v3.qr.rackQr)}`);
    check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
      norm(rackTrace?.scanned_code) === norm(v3.qr.rackQr),
    'the exact existing QR must resolve to one empty 100-piece TEST_ONLY rack');
    append({ event: 'RECOVERY_V5_RACK_TRACE_VERIFIED', rackId: Number(rack.id), rackQr: rack.qr_code,
      maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity) });

    await setupV8();
    check(blockedWrites.length === 0, 'the strict API guard observed an unauthorized write attempt');
    const binding = createRecoveryBinding({ plan, chain, v3Proof: v3, v2, prior, expectedInstanceId,
      session, actorUserId: actor.userId, queue, approval: v3.approval,
      containerQr: v3.qr.containerQr, trace: mixTrace, rack });
    writeOnce(path.join(store, NAMES.binding), binding, store);
    append({ event: 'RECOVERY_V5_BINDING_SEALED', queueId: Number(binding.queueId), rackId: Number(binding.rackId),
      bindingPayloadSha256: binding.artifactSeal.payloadSha256, guards: 60 });
    append({ event: 'V5_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
      v8ChainSha256: chain.fileSha256, previousActivationEventId: v4.activationEventId });
    sealJournal(recoveryFile, store);
  } catch (error) {
    if (journal) {
      try { journal({ event: 'RECOVERY_V5_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED',
        rackRequestContextCount: state.contextRackRequests, blockedWrites: blockedWrites.map(({ method, pathname }) => ({ method, pathname })) }); } catch {}
      try { await setupV8(); journal({ event: 'V5_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
        v8ChainSha256: chain.fileSha256 }); }
      catch (gateError) { try { journal({ event: 'V5_POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {} }
      const recoveryFile = path.join(store, NAMES.journal);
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
