'use strict';

// Opt-in only. Continues the exact pre-dispatch V2 recovery using its two
// existing QR identities. No receipt, ODC, or QR-batch write is repeated.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const mix = require('./run12-13-mix-preparation.v6.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const proof = require('./run12-v8-recovery-contract.v2.cjs');
const continuation = require('./run12-v8-recovery-contract.v3.cjs');
const requestGuard = require('./run12-v8-recovery-request-guard.v1.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');
const { sealBinding, payloadSha256 } = require('./run07-production-change.visible.v3.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const CONFIG = Object.freeze({
  runId: 'RUN-12',
  journal: 'run-12-v8.recovery.v3.jsonl',
  binding: 'run-12-v8.binding.v3.json',
  recoveryV2: 'run-12-v8.recovery.v2.jsonl',
  recoveryV2Seal: 'run-12-v8.recovery.v2.jsonl.sha256',
  prep: 'run-12-v6.prep.jsonl',
  prepSeal: 'run-12-v6.prep.jsonl.sha256',
  recoveryV1: 'run-12-v6.recovery.v1.jsonl',
  recoveryV1Seal: 'run-12-v6.recovery.v1.jsonl.sha256',
});
function check(ok, message, code = 'RUN12_V8_RECOVERY_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 recovery blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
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
  check(path.dirname(fs.realpathSync(file)) === root && fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink() &&
    fs.readFileSync(file).equals(bytes), 'write-once binding readback or protected path check failed');
}
function sealJournal(file, root) {
  const digest = sha256(fs.readFileSync(file));
  const sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(sidecar)) === root && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'protected journal seal readback failed');
  return digest;
}
function assertFreshOutputsAbsent(root) {
  const requiredAbsent = [CONFIG.journal, `${CONFIG.journal}.sha256`, CONFIG.binding,
    'run-12-v8.binding.v2.json',
    'run-12-v8.execution.v2.jsonl', 'run-12-v8.execution.v2.jsonl.sha256',
    'run-12-v8.execution.v3.jsonl', 'run-12-v8.execution.v3.jsonl.sha256'];
  for (const name of requiredAbsent) check(!fs.existsSync(path.join(root, name)),
    `a prior continuation, binding, or execution artifact exists (${name})`);
}
function installNoReceiptOrOdcWrites(context, blocked) {
  return context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== API) return route.continue();
    const pathName = url.pathname.toLowerCase();
    if (!requestGuard.isAllowedRecoveryRequest({ pathname: pathName, method: request.method() })) {
      blocked.push({ path: pathName, method: request.method() });
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
}
function writeBinding(root, plan, chain, prior, v2, qrProof, instanceId, session, actorId, queue, approval, containerQr, trace, rack) {
  const binding = sealBinding({
    format: 'traceflow-industrial-run12-v8-recovery-binding', formatVersion: 3, runId: 'RUN-12',
    status: 'SEALED', testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', provenance: 'TEST_ONLY_SYNTHETIC',
    executionKey: plan.executionKey, namespace: plan.fixtureNamespace, fixtureNamespace: plan.fixtureNamespace,
    catalogNamespace: plan.catalogNamespace, chainFileSha256: chain.fileSha256,
    v6ParentChainSha256: chain.parent.fileSha256,
    sourceCheckpoint: { originalPrepSha256: prior.prepSha256, recoveryV1Sha256: prior.recoveryV1Sha256,
      recoveryV2Sha256: v2.sha256, odcUuid: prior.odcUuid,
      childQrSha256: sha256(Buffer.from(JSON.stringify(prior.childQrs))) },
    target: { ...TARGET_IDENTITY, instanceId },
    references: { extruderId: Number(plan.extruderId), formulaId: Number(plan.source.formulaId),
      formulaCode: plan.source.formulaCode, ptiProductId: Number(plan.source.ptiProductId), ptiCode: plan.source.ptiCode,
      materialIds: plan.references.materialIds.map(Number) },
    shiftSessionId: Number(session.id), shiftCode: String(session.shift_code), supervisorUserId: Number(actorId),
    preparationId: Number(queue.process_preparation_id || trace?.traceable_item?.metadata?.preparation_id),
    queueId: Number(queue.id), containerTraceableId: Number(trace?.traceable_item?.id), mixtureQr: containerQr,
    existingQrBatches: { containerBatchId: Number(qrProof.batches[0].id), rackBatchId: Number(qrProof.batches[1].id),
      containerQr: qrProof.containerQr, rackQr: qrProof.rackQr, v2JournalSha256: v2.sha256 },
    initialKg: 500, remainingKg: 500, rackQrCodes: [rack.qr_code], rackIds: [Number(rack.id)], rackId: Number(rack.id),
    productionEntryIds: [], approval: { actorUserId: Number(approval?.actor_user_id || actorId),
      approverUserId: Number(approval?.approver_user_id), approverRole: String(approval?.approver_role_code || ''),
      approvalId: String(approval?.approval_id || ''), approvedAt: String(approval?.approved_at || '') },
  });
  check(binding.artifactSeal?.payloadSha256 === payloadSha256(binding) &&
    Number.isSafeInteger(binding.preparationId) && binding.preparationId > 0 &&
    Number.isSafeInteger(binding.containerTraceableId) && binding.containerTraceableId > 0 &&
    binding.approval.actorUserId === Number(actorId) && binding.approval.approverUserId > 0 &&
    binding.approval.approverUserId !== Number(actorId) && binding.approval.approvalId,
  'sealed V8 binding lacks exact queue, traceability, or distinct approval evidence');
  writeOnce(path.join(root, CONFIG.binding), binding, root);
  return binding;
}

test('RUN-12 V8 continues the exact pre-dispatch V2 recovery with existing QR identities', async ({ browser, page }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_RECOVERY_V3 !== '1', 'Explicit V8 recovery continuation opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_V8_RECOVERY_V3_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'exclusive RUN-12 lease, reviewed recovery, and active incoming-shift identity are required');
  h.assertProtectedStore();
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId });
  const operationKey = String(process.env.TRACEFLOW_RUN12_V8_RECOVERY_KEY || '').trim();
  check(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operationKey),
    'fresh operation UUID is required');
  const plan = proof.assertFreshOperationPlan({
    plan: v8.resolveRunPlan(chain, 'RUN-12', operationKey), operationKey,
    v8Document: chain.document, prior: { v6ExecutionKey: chain.parent.document.catalog.executionKey },
  });
  check(plan.fixtureNamespace !== proof.V6_NAMESPACE && plan.catalogNamespace !== proof.V6_NAMESPACE,
    'V8 operation and catalog namespaces must be distinct from the fulfilled V6 namespace');

  const store = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  assertFreshOutputsAbsent(store);
  const v2Raw = readProtectedBytes(path.join(store, CONFIG.recoveryV2), store, 'failed V2 recovery journal');
  const v2 = continuation.verifyV2NoMixDispatch({ raw: v2Raw,
    sidecar: h.protectedRead(path.join(store, CONFIG.recoveryV2Seal), store, 'failed V2 recovery seal'),
    expected: { namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      instanceId: expectedInstanceId, odcUuid: proof.ODC_UUID } });
  const prior = proof.verifyPreviousJournals({
    prepBytes: readProtectedBytes(path.join(store, CONFIG.prep), store, 'original V6 preparation journal'),
    prepSeal: h.protectedRead(path.join(store, CONFIG.prepSeal), store, 'original V6 preparation seal'),
    recoveryV1Bytes: readProtectedBytes(path.join(store, CONFIG.recoveryV1), store, 'V1 recovery journal'),
    recoveryV1Seal: h.protectedRead(path.join(store, CONFIG.recoveryV1Seal), store, 'V1 recovery seal'),
    expectedV6ChainSha256: chain.parent.fileSha256, expectedInstanceId,
    expectedMaterialIds: plan.references.materialIds,
  });
  const ingredients = chain.document.catalog.materials.map(row => ({ materialId: Number(row.materialId),
    quantity: Number(row.quantity), percentage: Number(row.percentage), unit: row.unit }));
  proof.assertRecipeMatchesJournal({ ingredients, prior });

  const release = h.acquireWriteLock();
  const contexts = [];
  const blockedWrites = [];
  let journal;
  const events = [];
  const append = event => {
    check(event?.operation !== 'QR_BATCH' && event?.event !== 'QR_BATCH_DISPATCH_ARMED',
      'v3 continuation is prohibited from creating another QR batch');
    proof.assertNoRepeatOperations([...events, event]);
    events.push(event);
    journal(event);
  };
  const makePage = async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    contexts.push(context);
    context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    await installNoReceiptOrOdcWrites(context, blockedWrites);
    return context.newPage();
  };
  try {
    await setupV8();
    const adminPage = await makePage();
    const processPage = await makePage();
    const health = await processPage.request.get(`${API}/api/health/test-target`, { timeout: 10000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), expectedInstanceId);
    await h.loginVisible(adminPage, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const actor = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION',
      ['extrusion.formulas.manage', 'qr.read']);
    const adminActor = h.assertAuthMe(await h.apiGet(adminPage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    check(actor.userId !== adminActor.userId, 'warehouse QR coordinator and extrusion operator must be distinct');
    const approver = h.loadMixApprover();
    assertSeparateApprover(approver, actor.userId);
    const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
    check(ownsActiveSession(session, actor.userId) && typeof session.shift_code === 'string',
      'incoming supervisor must own the same live, unexpired shift');

    const order = await h.apiGet(processPage, `/api/warehouse/consumption-orders/${encodeURIComponent(prior.odcUuid)}`);
    const traceReadbacks = await Promise.all(prior.receipts.map(row =>
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(row.childQr)}`)));
    const fulfilled = proof.verifySurtidaOrder({ order, ingredients, prior, traceReadbacks });
    const formulaDetail = await h.apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(plan.source.formulaId)}`);
    const recipe = h.buildRecipe(formulaDetail, plan.source, plan.references.materialIds);
    proof.assertFifoBinding({ recipe, childQrByMaterial: fulfilled.children });
    const queueGroup = await mix.assertQueueMachineEmpty(processPage, plan.extruderId);
    const [existingBatches, availableCodes, areas] = await Promise.all([
      h.apiGet(processPage, '/api/qr/batches?limit=500'),
      h.apiGet(adminPage, '/api/qr/identity-requests/available-codes?limit=500&offset=0'),
      h.apiGet(processPage, '/api/areas'),
    ]);
    const expectedBatchProof = continuation.verifyV2Events(v2.events, {
      namespace: plan.fixtureNamespace, operationKey: plan.executionKey,
      v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      instanceId: expectedInstanceId, odcUuid: proof.ODC_UUID,
    });
    const qrProof = continuation.assertExistingQrBatches({ batchRows: existingBatches,
      availableCodeRows: availableCodes, areaRows: areas,
      proof: expectedBatchProof, namespace: plan.fixtureNamespace });
    proof.assertNoRepeatOperations(events);

    await setupV8();
    const recoveryFile = path.join(store, CONFIG.journal);
    journal = h.createProtectedJournal(recoveryFile, { event: 'RECOVERY_V3_PREFLIGHT', runId: 'RUN-12',
      namespace: plan.fixtureNamespace, operationKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      previousRecoveryV2Sha256: v2.sha256,
      originalPrepSha256: prior.prepSha256, recoveryV1Sha256: prior.recoveryV1Sha256,
      odcUuid: prior.odcUuid, guards: 60 });
    events.push({ event: 'RECOVERY_V3_PREFLIGHT' });
    append({ event: 'RECOVERY_V3_LIVE_STATE_VERIFIED', orderUuid: prior.odcUuid, status: order.status,
      receiptCount: prior.receipts.length, childQrs: fulfilled.children, childCount: Object.keys(fulfilled.children).length,
      recipe: ingredients.map(row => ({ materialId: row.materialId, quantity: row.quantity, unit: row.unit })),
      fifoChecked: true, extruderId: Number(plan.extruderId), queueBefore: queueGroup.machine?.code || 'EXT-05',
      actorUserId: actor.userId, shiftSessionId: Number(session.id), guards: 60 });
    append({ event: 'RECOVERY_V3_EXISTING_QR_REUSED', previousRecoveryV2Sha256: v2.sha256,
      containerBatchId: Number(qrProof.batches[0].id), rackBatchId: Number(qrProof.batches[1].id),
      containerQr: qrProof.containerQr, rackQr: qrProof.rackQr, bothUnassigned: true });

    append({ event: 'RECOVERY_V3_MIX_BEGIN', runId: 'RUN-12', formulaId: Number(plan.source.formulaId),
      formulaCode: plan.source.formulaCode, inputCount: 6, containerQr: qrProof.containerQr });
    const mixed = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: plan.source,
      containerQr: qrProof.containerQr,
      expectedQrByMaterial: new Map(Object.entries(fulfilled.children).map(([materialId, qrCode]) => [Number(materialId), qrCode])),
      approver, actorUserId: actor.userId, sessionId: Number(session.id), journal: append, runId: 'RUN-12' });
    check(mixed.status === 'EN_ESPERA' && Number(mixed.row.formula_id) === Number(plan.source.formulaId) &&
      Number(mixed.row.output_pti_product_id) === Number(plan.source.ptiProductId),
    'persisted V8 mix must be the exact sealed waiting queue');
    const active = await activatePreparedQueueThroughUi(processPage, { runId: 'RUN-12', queue: mixed.row,
      extruderId: plan.extruderId, formulaId: plan.source.formulaId, sessionId: session.id, journal: append });
    const [balance, activeGroups, mixTrace] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(qrProof.containerQr)}`),
      h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(qrProof.containerQr)}`),
    ]);
    const group = h.records(activeGroups).find(row => Number(row?.machine?.id) === Number(plan.extruderId));
    const liveQueue = group?.active;
    const prepId = Number(active.process_preparation_id || mixTrace?.traceable_item?.metadata?.preparation_id);
    check(active.status === 'ACTIVA' && Number(liveQueue?.id) === Number(active.id) &&
      Number(liveQueue?.formula_id) === Number(plan.source.formulaId) &&
      Number(liveQueue?.output_pti_product_id) === Number(plan.source.ptiProductId) &&
      Number(balance.batch_size_kg) === 500 && Number(balance.remaining_mixture_kg) === 500 &&
      Number(balance.good_output_kg) === 0 && Number(balance.total_scrap_kg) === 0 &&
      Number.isSafeInteger(prepId) && prepId > 0 && Number(mixTrace?.traceable_item?.id) > 0,
    'persisted active queue, 500 kg balance, or mix traceability differs');
    const mixParents = mixTrace?.traceability_links?.parents || [];
    check(mixParents.length === 6 && ingredients.every(row => {
      const node = mixParents.find(parent => normalizeText(parent.qrId) === normalizeText(fulfilled.children[row.materialId]));
      return node && node.link_type === 'PREPARACION_FORMULA' &&
        Math.abs(Number(node.quantity_generated) - Number(balance.batch_size_kg)) < 0.001 &&
        (node.quantity_used == null || Math.abs(Number(node.quantity_used) - Number(row.quantity)) < 0.001) &&
        Math.abs(Number.parseFloat(String(node.quantity || '').split(' ')[0]) - Number(row.quantity)) < 0.001;
    }), 'persisted mixture genealogy must retain the six exact ODC inputs and link each to the full 500 kg container output');
    append({ event: 'RECOVERY_V3_MIX_PERSISTED', queueId: Number(active.id), preparationId: prepId,
      containerQr: qrProof.containerQr, remainingKg: Number(balance.remaining_mixture_kg),
      genealogyParents: mixParents.length, activationStatus: active.status });

    await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const rack = await mix.createRackThroughVisibleUi(processPage, { qrCode: qrProof.rackQr,
      namespace: plan.fixtureNamespace, journal: append });
    const rackTrace = await h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(qrProof.rackQr)}`);
    check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
      normalizeText(rackTrace?.scanned_code) === normalizeText(qrProof.rackQr),
    'the reused empty 100-piece V8 rack QR must have an exact persisted traceability readback');

    await setupV8();
    check(blockedWrites.length === 0, 'receipt or ODC write was blocked by the recovery route guard');
    const binding = writeBinding(store, plan, chain, prior, v2, qrProof, expectedInstanceId, session, actor.userId, active,
      mixed.approval, qrProof.containerQr, mixTrace, rack);
    append({ event: 'RECOVERY_V3_BINDING_SEALED', queueId: binding.queueId, rackId: binding.rackId,
      bindingSha256: binding.artifactSeal.payloadSha256, guards: 60 });
    proof.assertNoRepeatOperations(events);
    append({ event: 'V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: chain.fileSha256 });
    sealJournal(recoveryFile, store);
  } catch (error) {
    if (journal) {
      try {
        proof.assertNoRepeatOperations(events);
        journal({ event: 'RECOVERY_V3_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED', previousRecoveryV2Sha256: v2.sha256 });
      } catch { /* Preserve the first failure and existing write evidence. */ }
      try { await setupV8(); journal({ event: 'V3_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 }); }
      catch (gateError) {
        try { journal({ event: 'V3_POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {}
      }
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

function normalizeText(value) { return String(value || '').trim().toUpperCase(); }
