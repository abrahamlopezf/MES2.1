'use strict';

// Continues from the sealed V6 pre-dispatch failure proof. It creates only the reserved V8 TEST_ONLY rack QR.
// The active mix is not reactivated, resubmitted, consumed, or otherwise changed.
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
const v5Contract = require('./run12-v8-recovery-contract.v5.cjs');
const recovery = require('./run12-v8-recovery-contract.v6.cjs');
const recoveryV6 = require('./run12-v8-recovery-contract.v7.cjs');
const { createRecoveryBinding } = require('./run12-v8-recovery-binding.v4.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');
const { assertWarehouseIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const activationContract = require('./run07-queue-activation-ui.v1.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const NAMES = Object.freeze({
  journal: 'run-12-v8.recovery.v7.jsonl', binding: 'run-12-v8.binding.v3.json',
  v2: 'run-12-v8.recovery.v2.jsonl', v3: 'run-12-v8.recovery.v3.jsonl',
  v4: 'run-12-v8.recovery.v4.jsonl', v5: 'run-12-v8.recovery.v5.jsonl',
  prep: 'run-12-v6.prep.jsonl', recoveryV1: 'run-12-v6.recovery.v1.jsonl',
  v6Recovery: 'run-12-v8.recovery.v6.jsonl',
});

function check(ok, message, code = 'RUN12_V8_RECOVERY_V7_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 rack continuation blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function norm(value) { return String(value || '').trim().toUpperCase(); }
function rows(value) { return h.records(value); }
function readProtectedBytes(file, root, label) {
  h.protectedRead(file, root, label);
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
    `${label} is not a regular file in protected storage`);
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
  const digest = sha256(fs.readFileSync(file)), sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(sidecar)) === root && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'V7 protected journal seal readback failed');
  return digest;
}
function assertAbsent(root) {
  for (const name of [NAMES.journal, `${NAMES.journal}.sha256`, NAMES.binding,
    'run-12-v8.execution.v2.jsonl', 'run-12-v8.execution.v3.jsonl']) {
    check(!fs.existsSync(path.join(root, name)), `V7 continuation artifact already exists (${name}), refusing to repeat`);
  }
}
function assertBatchReadbacks(batchRows, areaRows, expected) {
  const areas = rows(areaRows).filter(row => norm(row.code) === 'EXTRUSION' && row.is_active === true);
  check(areas.length === 1, 'active EXTRUSION area is missing or ambiguous');
  for (const expectedBatch of [
    { id: 22, qr: expected.containerQr, label: 'mix container' },
    { id: 23, qr: expected.rackQr, label: 'PTI racks' },
  ]) {
    const matches = rows(batchRows).filter(row => Number(row.id) === expectedBatch.id);
    check(matches.length === 1 && Number(matches[0].quantity) === 1 &&
      String(matches[0].notes || '') === `[${expected.namespace}] TEST_ONLY RUN-12 ${expectedBatch.label}` &&
      Number(matches[0].assigned_area?.id) === Number(areas[0].id) &&
      norm(matches[0].assigned_area?.code) === 'EXTRUSION', `reserved batch ${expectedBatch.id} changed`);
  }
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
    if (method === 'POST' && pathname === '/api/extrusion/racks' && state.stage === 'RACK') {
      const keys = body && Object.keys(body).sort();
      if (keys && keys.every(key => ['virgin_qr_code', 'max_capacity'].includes(key)) &&
          norm(body.virgin_qr_code) === norm(state.rackQr) && Number(body.max_capacity) === 100) {
        state.contextRackRequestCount += 1;
        if (state.contextRackRequestCount === 1) return route.continue();
      }
    }
    blocked.push({ method, pathname });
    state.append?.({ event: 'V7_WRITE_BLOCKED_NO_DISPATCH', method, pathname });
    return route.abort('blockedbyclient');
  });
}

test('RUN-12 V8 continues from sealed V6 pre-dispatch failure and registers only the reserved rack QR', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_RECOVERY_V7 !== '1', 'Explicit V8 V6 recovery continuation opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_V8_RECOVERY_V7_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'exclusive RUN-12 lease, reviewed V6 continuation, and incoming supervisor identity are required');
  h.assertProtectedStore();
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId });
  const plan = v8.resolveRunPlan(chain, 'RUN-12', 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894');
  const store = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  assertAbsent(store);
  const v6Proof = recoveryV6.verifyV6Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v6Recovery), store, 'immutable V6 pre-dispatch journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v6Recovery}.sha256`), store, 'V6 pre-dispatch seal'),
    expected: { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
      v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace,
      operationKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      v4Sha256: v5Contract.V4_JOURNAL_SHA256 },
  });

  const v2 = v2Contract.verifyV2NoMixDispatch({
    raw: readProtectedBytes(path.join(store, NAMES.v2), store, 'immutable V2 QR batch journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v2}.sha256`), store, 'V2 QR batch seal'),
    expected: { namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      instanceId: expectedInstanceId, odcUuid: prepProof.ODC_UUID },
  });
  const prior = prepProof.verifyPreviousJournals({
    prepBytes: readProtectedBytes(path.join(store, NAMES.prep), store, 'immutable V6 preparation journal'),
    prepSeal: h.protectedRead(path.join(store, `${NAMES.prep}.sha256`), store, 'V6 preparation seal'),
    recoveryV1Bytes: readProtectedBytes(path.join(store, NAMES.recoveryV1), store, 'immutable V1 recovery journal'),
    recoveryV1Seal: h.protectedRead(path.join(store, `${NAMES.recoveryV1}.sha256`), store, 'V1 recovery seal'),
    expectedV6ChainSha256: chain.parent.fileSha256, expectedInstanceId,
    expectedMaterialIds: plan.references.materialIds,
  });
  const ingredients = chain.document.catalog.materials.map(row => ({ materialId: Number(row.materialId),
    quantity: Number(row.quantity), percentage: Number(row.percentage), unit: row.unit }));
  prepProof.assertRecipeMatchesJournal({ ingredients, prior });
  const v3 = v3Contract.verifyV3Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v3), store, 'immutable V3 mix journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v3}.sha256`), store, 'V3 mix seal'),
    expected: { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
      v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      catalogNamespace: plan.catalogNamespace, originalPrepSha256: prior.prepSha256,
      recoveryV1Sha256: prior.recoveryV1Sha256, odcUuid: prior.odcUuid, extruderId: Number(plan.extruderId),
      formulaId: Number(plan.source.formulaId), formulaCode: plan.source.formulaCode,
      ptiProductId: Number(plan.source.ptiProductId) },
  });
  const v4 = require('./run12-v8-recovery-contract.v5.cjs').verifyV4Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v4), store, 'immutable V4 activation journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v4}.sha256`), store, 'V4 activation seal'),
    expected: { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
      v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      catalogNamespace: plan.catalogNamespace, v2Sha256: v2.sha256, extruderId: Number(plan.extruderId),
      formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      actorUserId: v3.actorUserId, shiftSessionId: v3.shiftSessionId, containerQr: v3.qr.containerQr,
      activationEventId: 187 },
  });
  const v5 = recovery.verifyV5Journal({
    raw: readProtectedBytes(path.join(store, NAMES.v5), store, 'immutable V5 active-state journal'),
    sidecar: h.protectedRead(path.join(store, `${NAMES.v5}.sha256`), store, 'V5 active-state seal'),
    expected: { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
      v6ChainSha256: chain.parent.fileSha256, namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      catalogNamespace: plan.catalogNamespace, v2Sha256: v2.sha256, v3Sha256: v3.sha256, v4Sha256: v4.sha256,
      formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      activationEventId: v4.activationEventId, actorUserId: v3.actorUserId, shiftSessionId: v3.shiftSessionId,
      rackQr: v3.qr.rackQr },
  });

  const release = h.acquireWriteLock();
  const contexts = [];
  const blockedWrites = [];
  const state = { stage: 'PREFLIGHT', rackQr: v3.qr.rackQr, contextRackRequestCount: 0, append: null };
  let journal;
  const events = [];
  const append = event => {
    check(!['MIX', 'QUEUE_ACTIVATION', 'QR_BATCH', 'ODC_FULFILLMENT', 'MATERIAL_RECEIPT'].includes(
      String(event?.operation || '').toUpperCase()), 'V7 may not repeat activation, mixing, ODC, receipt, or QR batch work');
    events.push(event); journal(event);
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
    const warehouse = h.assertAuthMe(await h.apiGet(warehousePage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    assertWarehouseIndustrialQrActor(await h.apiGet(warehousePage, '/api/auth/me'));
    check(actor.userId === v5.actorUserId && actor.userId === v3.actorUserId && actor.userId !== warehouse.userId,
      'the V3/V5 supervisor and distinct warehouse QR observer identities must match');
    const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
    check(ownsActiveSession(session, actor.userId) && Number(session.id) === v5.shiftSessionId && session.status === 'ABIERTO',
      'the RUN-12 queue owner must still own the open incoming shift');
    const queueGroups = rows(await h.apiGet(processPage, '/api/extrusion/queue'));
    const active = v5Contract.assertSingleActiveQueue(queueGroups, { extruderId: Number(plan.extruderId),
      queueId: v5.queueId, formulaId: Number(plan.source.formulaId), ptiProductId: Number(plan.source.ptiProductId),
      shiftSessionId: v5.shiftSessionId, containerQr: v3.qr.containerQr });
    const queue = active.row;
    const [balance, mixTrace, batches, areas, available, racks] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(v3.qr.containerQr)}`),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(v3.qr.containerQr)}`),
      h.apiGet(processPage, '/api/qr/batches?limit=500'), h.apiGet(processPage, '/api/areas'),
      h.apiGet(warehousePage, '/api/qr/identity-requests/available-codes?limit=500&offset=0'),
      h.apiGet(processPage, '/api/extrusion/racks'),
    ]);
    v5Contract.assertActiveMixBalance({ queue, balance, expected: { queueId: v5.queueId } });
    activationContract.assertAfter(queueGroups, queue,
      { extruderId: Number(plan.extruderId), source: { formulaId: Number(plan.source.formulaId) } },
      Number(session.id), mixTrace);
    v3Contract.assertPreparedMixGenealogy({ trace: mixTrace, children: v3.live.childQrs,
      ingredients, outputKg: Number(balance.batch_size_kg) });
    const availableRack = rows(available).filter(row => Number(row.batch_id) === 23 &&
      norm(row.qr_code) === norm(v3.qr.rackQr) && norm(row.status) === 'UNASSIGNED' && row.is_active === true);
    check(availableRack.length === 1 && !rows(racks).some(row => norm(row.qr_code) === norm(v3.qr.rackQr)),
      'the one reserved rack QR remains unused and no duplicate rack exists');
    assertBatchReadbacks(batches, areas, { namespace: plan.fixtureNamespace,
      containerQr: v3.qr.containerQr, rackQr: v3.qr.rackQr });

    await setupV8();
    const recoveryFile = path.join(store, NAMES.journal);
    journal = h.createProtectedJournal(recoveryFile, { event: 'RECOVERY_V7_PREFLIGHT', runId: 'RUN-12',
      namespace: plan.fixtureNamespace, executionKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      target: { ...TARGET_IDENTITY, instanceId: expectedInstanceId },
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      previousRecoveryV2Sha256: v2.sha256, previousRecoveryV3Sha256: v3.sha256,
      previousRecoveryV4Sha256: v4.sha256, previousRecoveryV5Sha256: v5.sha256,
      previousRecoveryV6Sha256: v6Proof.sha256,
      queueId: Number(queue.id), activationTraceEventId: v5.activationEventId,
      actorUserId: actor.userId, shiftSessionId: Number(session.id), rackQr: v3.qr.rackQr, guards: 60 });
    events.push({ event: 'RECOVERY_V7_PREFLIGHT' });
    append({ event: 'RECOVERY_V7_ACTIVE_STATE_VERIFIED', queueId: Number(queue.id), status: queue.status,
      remainingKg: Number(balance.remaining_mixture_kg), productionEntries: balance.production_entries.length,
      scrapLogs: balance.scrap_logs.length, activationTraceEventId: v5.activationEventId,
      rackQr: v3.qr.rackQr, rackUnassigned: true, guards: 60 });
    if (v4.activationCounterDiscrepancy) append({
      event: 'RECOVERY_V7_PRIOR_ACTIVATION_COUNTER_DISCREPANCY',
      sourceJournal: NAMES.v4,
      sourceJournalSha256: v4.sha256,
      reportedActivationRequests: 0,
      observedActivationDispatches: v4.observedActivationDispatches,
      observedActivationReadbacks: v4.observedActivationReadbacks,
      persistedTraceEventId: v4.activationEventId,
      reconciledByReadOnlyV5State: true,
    });

    state.stage = 'RACK';
    await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const rack = await mix.createRackThroughVisibleUi(processPage, { qrCode: v3.qr.rackQr,
      namespace: plan.fixtureNamespace, journal: event => append({ ...event, runId: 'RUN-12' }) });
    const rackTrace = await h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(v3.qr.rackQr)}`);
    check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
      norm(rackTrace?.scanned_code) === norm(v3.qr.rackQr) && Number(rack.id) > 0,
    'the reused QR must now identify one empty 100-piece TEST_ONLY rack with traceability');
    append({ event: 'RECOVERY_V7_RACK_PERSISTED', rackId: Number(rack.id), rackCode: rack.rack_code,
      rackQr: rack.qr_code, maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity) });

    await setupV8();
    check(blockedWrites.length === 0, 'the QA write guard observed an unauthorized mutation attempt');
    const binding = createRecoveryBinding({ plan, chain, v3Proof: v3, v2, prior, expectedInstanceId,
      session, actorUserId: actor.userId, queue, approval: v3.approval,
      containerQr: v3.qr.containerQr, trace: mixTrace, rack });
    writeOnce(path.join(store, NAMES.binding), binding, store);
    append({ event: 'RECOVERY_V7_BINDING_SEALED', queueId: Number(binding.queueId), rackId: Number(binding.rackId),
      bindingPayloadSha256: binding.artifactSeal.payloadSha256, guards: 60 });
    append({ event: 'V7_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
      v8ChainSha256: chain.fileSha256, activationTraceEventId: v5.activationEventId });
    sealJournal(recoveryFile, store);
  } catch (error) {
    if (journal) {
      try { journal({ event: 'RECOVERY_V7_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED',
        rackRequestContextCount: state.contextRackRequestCount,
        blockedWrites: blockedWrites.map(({ method, pathname }) => ({ method, pathname })) }); } catch {}
      try { await setupV8(); journal({ event: 'V7_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
        v8ChainSha256: chain.fileSha256 }); }
      catch (gateError) { try { journal({ event: 'V7_POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {} }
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
