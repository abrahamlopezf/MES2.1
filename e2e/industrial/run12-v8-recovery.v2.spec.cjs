'use strict';

// Opt-in only. Reuses the exact fulfilled V6 ODC, never repeats receipts or ODC actions,
// and creates a fresh V8 mix operation on the sealed V8 EXT-05 lane.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const mix = require('./run12-13-mix-preparation.v6.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const proof = require('./run12-v8-recovery-contract.v2.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');
const { sealBinding, payloadSha256 } = require('./run07-production-change.visible.v3.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const CONFIG = Object.freeze({
  runId: 'RUN-12',
  journal: 'run-12-v8.recovery.v2.jsonl',
  binding: 'run-12-v8.binding.v2.json',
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
function qrJournalPath(root, label, namespace) {
  const key = crypto.createHash('sha256').update(`RUN-12\n${namespace}\n${label}`).digest('hex').slice(0, 24);
  return path.join(root, `run-12-qr-api.${key}.journal.jsonl`);
}
function assertFreshOutputsAbsent(root, namespace) {
  const requiredAbsent = [CONFIG.journal, `${CONFIG.journal}.sha256`, CONFIG.binding,
    'run-12-v8.execution.v2.jsonl', 'run-12-v8.execution.v2.jsonl.sha256',
    path.basename(qrJournalPath(root, 'mix container', namespace)),
    path.basename(qrJournalPath(root, 'PTI racks', namespace))];
  for (const name of requiredAbsent) check(!fs.existsSync(path.join(root, name)),
    `prior recovery, binding, execution, or QR journal exists (${name})`);
}
function installNoReceiptOrOdcWrites(context, blocked) {
  return context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== API) return route.continue();
    const pathName = url.pathname.toLowerCase();
    const forbidden = pathName.startsWith('/api/warehouse/consumption-orders') ||
      pathName.startsWith('/api/warehouse/receive') || pathName.startsWith('/api/warehouse/inventory') ||
      pathName === '/api/reception' || pathName.startsWith('/api/reception/');
    if (forbidden && !['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase())) {
      blocked.push({ path: pathName, method: request.method() });
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
}
function writeBinding(root, plan, chain, prior, instanceId, session, actorId, queue, approval, containerQr, trace, rack) {
  const binding = sealBinding({
    format: 'traceflow-industrial-run12-v8-recovery-binding', formatVersion: 2, runId: 'RUN-12',
    status: 'SEALED', testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', provenance: 'TEST_ONLY_SYNTHETIC',
    executionKey: plan.executionKey, namespace: plan.fixtureNamespace, fixtureNamespace: plan.fixtureNamespace,
    catalogNamespace: plan.catalogNamespace, chainFileSha256: chain.fileSha256,
    v6ParentChainSha256: chain.parent.fileSha256,
    sourceCheckpoint: { originalPrepSha256: prior.prepSha256, recoveryV1Sha256: prior.recoveryV1Sha256,
      odcUuid: prior.odcUuid, childQrSha256: sha256(Buffer.from(JSON.stringify(prior.childQrs))) },
    target: { ...TARGET_IDENTITY, instanceId },
    references: { extruderId: Number(plan.extruderId), formulaId: Number(plan.source.formulaId),
      formulaCode: plan.source.formulaCode, ptiProductId: Number(plan.source.ptiProductId), ptiCode: plan.source.ptiCode,
      materialIds: plan.references.materialIds.map(Number) },
    shiftSessionId: Number(session.id), shiftCode: String(session.shift_code), supervisorUserId: Number(actorId),
    preparationId: Number(queue.process_preparation_id || trace?.traceable_item?.metadata?.preparation_id),
    queueId: Number(queue.id), containerTraceableId: Number(trace?.traceable_item?.id), mixtureQr: containerQr,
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

test('RUN-12 V8 resumes the exact fulfilled V6 ODC and creates a new V8 mix', async ({ browser, page }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_RECOVERY !== '1', 'Explicit V8 recovery opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_RUN12_V8_RECOVERY_REVIEWED === '1' &&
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
  assertFreshOutputsAbsent(store, plan.fixtureNamespace);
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
    const existingBatches = h.records(await h.apiGet(processPage, '/api/qr/batches?limit=500'));
    const newBatchNotes = ['mix container', 'PTI racks'].map(label => `[${plan.fixtureNamespace}] TEST_ONLY RUN-12 ${label}`);
    check(!existingBatches.some(row => newBatchNotes.includes(String(row.notes || ''))),
      'new V8 namespace already appears in a live QR batch');
    proof.assertNoRepeatOperations(events);

    await setupV8();
    const recoveryFile = path.join(store, CONFIG.journal);
    journal = h.createProtectedJournal(recoveryFile, { event: 'RECOVERY_PREFLIGHT', runId: 'RUN-12',
      namespace: plan.fixtureNamespace, operationKey: plan.executionKey, catalogNamespace: plan.catalogNamespace,
      instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256, v6ChainSha256: chain.parent.fileSha256,
      originalPrepSha256: prior.prepSha256, recoveryV1Sha256: prior.recoveryV1Sha256,
      odcUuid: prior.odcUuid, guards: 60 });
    events.push({ event: 'RECOVERY_PREFLIGHT' });
    append({ event: 'RECOVERY_LIVE_STATE_VERIFIED', orderUuid: prior.odcUuid, status: order.status,
      receiptCount: prior.receipts.length, childQrs: fulfilled.children, childCount: Object.keys(fulfilled.children).length,
      recipe: ingredients.map(row => ({ materialId: row.materialId, quantity: row.quantity, unit: row.unit })),
      fifoChecked: true, extruderId: Number(plan.extruderId), queueBefore: queueGroup.machine?.code || 'EXT-05',
      actorUserId: actor.userId, shiftSessionId: Number(session.id), guards: 60 });

    const containerBatch = await mix.createQrBatchForMix(adminPage, processPage, { runId: 'RUN-12', area: 'EXTRUSION',
      quantity: 1, namespace: plan.fixtureNamespace, label: 'mix container', journal: append });
    const rackBatch = await mix.createQrBatchForMix(adminPage, processPage, { runId: 'RUN-12', area: 'EXTRUSION',
      quantity: 1, namespace: plan.fixtureNamespace, label: 'PTI racks', journal: append });
    check(containerBatch.tokens.length === 1 && rackBatch.tokens.length === 1 &&
      containerBatch.batch.id !== rackBatch.batch.id && containerBatch.tokens[0].code !== rackBatch.tokens[0].code,
    'fresh unique TEST_ONLY container and rack QRs are required');

    append({ event: 'RECOVERY_MIX_BEGIN', runId: 'RUN-12', formulaId: Number(plan.source.formulaId),
      formulaCode: plan.source.formulaCode, inputCount: 6, containerQr: containerBatch.tokens[0].code });
    const mixed = await mix.mixThroughVisibleUi(processPage, { scenario: plan, formula: plan.source,
      containerQr: containerBatch.tokens[0].code,
      expectedQrByMaterial: new Map(Object.entries(fulfilled.children).map(([id, code]) => [Number(id), code])),
      approver, actorUserId: actor.userId, sessionId: Number(session.id), journal: append });
    check(mixed.status === 'EN_ESPERA' && Number(mixed.row.formula_id) === Number(plan.source.formulaId) &&
      Number(mixed.row.output_pti_product_id) === Number(plan.source.ptiProductId),
    'persisted V8 mix must be the exact sealed waiting queue');
    const active = await activatePreparedQueueThroughUi(processPage, { runId: 'RUN-12', queue: mixed.row,
      extruderId: plan.extruderId, formulaId: plan.source.formulaId, sessionId: session.id, journal: append });
    const [balance, activeGroups, mixTrace] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`),
      h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(containerBatch.tokens[0].code)}`),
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
        Math.abs(Number(node.quantity_generated) - Number(row.quantity)) < 0.001 &&
        Math.abs(Number.parseFloat(String(node.quantity || '').split(' ')[0]) - Number(row.quantity)) < 0.001;
    }), 'persisted mixture genealogy must retain the six exact ODC child QR inputs and recipe quantities');
    append({ event: 'RECOVERY_MIX_PERSISTED', queueId: Number(active.id), preparationId: prepId,
      containerQr: containerBatch.tokens[0].code, remainingKg: Number(balance.remaining_mixture_kg),
      genealogyParents: mixParents.length, activationStatus: active.status });

    await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const rack = await mix.createRackThroughVisibleUi(processPage, { qrCode: rackBatch.tokens[0].code,
      namespace: plan.fixtureNamespace, journal: append });
    const rackTrace = await h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(rackBatch.tokens[0].code)}`);
    check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 100 &&
      normalizeText(rackTrace?.scanned_code) === normalizeText(rackBatch.tokens[0].code),
    'the new empty 100-piece V8 rack must have an exact persisted traceability readback');

    await setupV8();
    check(blockedWrites.length === 0, 'receipt or ODC write was blocked by the recovery route guard');
    const binding = writeBinding(store, plan, chain, prior, expectedInstanceId, session, actor.userId, active,
      mixed.approval, containerBatch.tokens[0].code, mixTrace, rack);
    append({ event: 'RECOVERY_BINDING_SEALED', queueId: binding.queueId, rackId: binding.rackId,
      bindingSha256: binding.artifactSeal.payloadSha256, guards: 60 });
    proof.assertNoRepeatOperations(events);
    append({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: chain.fileSha256 });
    sealJournal(recoveryFile, store);
  } catch (error) {
    if (journal) {
      try {
        proof.assertNoRepeatOperations(events);
        journal({ event: 'RECOVERY_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED' });
      } catch { /* Preserve the first failure and existing write evidence. */ }
      try { await setupV8(); journal({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 }); }
      catch (gateError) {
        try { journal({ event: 'POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {}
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
