'use strict';

// One run per exclusive lease. The second run must use a fresh UUID and fresh lots.
const path = require('node:path');
const fs = require('node:fs');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { verifyMixReadbacks } = require('./run04-05-mix-contract.v3.cjs');
const { queueSnapshot, assertExistingQueuesUnchanged } = require('./run04-05-ext04-contract.v1.cjs');
const { makeV7MixPlan } = require('./run04-05-v7-contract.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const { scopeFor, assertOdcCaptureReady } = require('./industrial-odc-notification-proof.v1.cjs');
const { loadRunApprover, assertRunApprover } = require('./run04-05-mix-approval.v3.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const v7 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
const industrialGlobalSetup = require('./industrial-global-setup.v7.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');

function check(condition, message) {
  if (!condition) throw new Error(`RUN-04/05 refused: ${message}`);
}
function equalCode(a, b) { return String(a || '').toUpperCase() === String(b || '').toUpperCase(); }

test('Industrial RUN-04/05 isolated mix and genealogy', async ({ browser }) => {
  test.setTimeout(600000);
  test.skip(process.env.TRACEFLOW_RUN04_05_V7_VISIBLE !== '1', 'Explicit opt-in required.');
  const runId = process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE;
  check(['RUN-04', 'RUN-05'].includes(runId) && process.env.TRACEFLOW_RUN04_05_V7_REVIEWED === '1', 'reviewed exclusive run lease required');
  h.assertProtectedStore();
  const localDataDir = process.env.LOCALAPPDATA;
  const instanceId = readIndustrialExpectedInstanceId(localDataDir);
  const chain = v7.readAndVerifyExtensionChainV7({ localDataDir, expectedInstanceId: instanceId });
  const plan = makeV7MixPlan({ runId, executionKey: process.env.TRACEFLOW_RUN_EXECUTION_KEY, chain });
  const approver = loadRunApprover(runId, localDataDir);
  const release = h.acquireWriteLock();
  let adminContext, processContext, stockContext, journal;
  try {
    await industrialGlobalSetup();
    const warehouse = h.loadActor('ADMIN_ALM', 'ALMACEN');
    const stockActor = h.loadActor('SUP_ALM', 'ALMACEN');
    const supervisor = h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    adminContext = await browser.newContext();
    processContext = await browser.newContext();
    stockContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const processPage = await processContext.newPage();
    const stock = await stockContext.newPage();
    const health = await processPage.request.get('http://127.0.0.1:4001/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(admin, warehouse, 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, supervisor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, stockActor, 'SUP_ALM', 'ALMACEN');
    const adminMe = h.assertAuthMe(await h.apiGet(admin, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    const supervisorMe = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
    assertRunApprover(approver, supervisorMe.userId);
    const stockAuth = validateWarehouseObserverIdentity(200, await h.apiGet(stock, '/api/auth/me'), adminMe.areaId);
    check(['qr.generate', 'qr.create'].some(p => adminMe.permissions.includes(p)) && stockAuth.valid, 'authorized warehouse actors required');
    const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
    check(session?.status === 'ABIERTO' && session.is_expired !== true && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === supervisorMe.userId, 'active owned shift required');
    const [detail, machines, ptis] = await Promise.all([
      h.apiGet(processPage, `/api/extrusion/formulas/${plan.formula.formulaId}`),
      h.apiGet(processPage, '/api/extrusion/machines'), h.apiGet(processPage, '/api/extrusion/pti-products?is_active=true'),
    ]);
    const machine = h.records(machines).find(m => Number(m.id) === plan.extruderId);
    const pti = h.records(ptis).find(p => Number(p.id) === plan.formula.ptiProductId);
    check(machine?.code === plan.extruderCode && machine.is_active === true && machine.status === 'ACTIVE' &&
      Number(pti?.formula_id) === plan.formula.formulaId && pti?.color === 'AZUL' && pti?.is_active === true, 'sealed machine and PTI required');
    const recipe = h.buildRecipe(detail, plan.formula, plan.references.materialIds);
    const notificationScope = scopeFor({ namespace: plan.fixtureNamespace, actorId: supervisorMe.userId, recipe });
    await assertOdcCaptureReady(processPage, notificationScope, instanceId);
    check(detail.all_materials_available !== true, 'dedicated stock must be empty before receiving');
    const materials = await h.preflightMaterialReceivability(admin, plan, stock, chain, processPage);
    await industrialGlobalSetup();
    const store = path.join(localDataDir, 'TraceFlow', 'qa-industrial');
    const otherRun = runId === 'RUN-04' ? 'run-05' : 'run-04';
    const otherJournal = path.join(store, `${otherRun}-v7-execution.journal.jsonl`);
    if (fs.existsSync(otherJournal)) {
      const stat = fs.lstatSync(otherJournal);
      check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(otherJournal)) === fs.realpathSync(store), 'invalid prior journal');
      const prior = JSON.parse(fs.readFileSync(otherJournal, 'utf8').split(/\r?\n/)[0]);
      check(prior.event === 'PREFLIGHT_VERIFIED' && prior.executionKey && prior.executionKey !== plan.executionKey, 'distinct execution UUID required');
    }
    journal = h.createProtectedJournal(path.join(store, `${runId.toLowerCase()}-v7-execution.journal.jsonl`),
      { event: 'PREFLIGHT_VERIFIED', runId, executionKey: plan.executionKey, namespace: plan.fixtureNamespace, instanceId, chainSha256: chain.fileSha256, guards: 60, actorId: supervisorMe.userId });
    const materialBatch = await h.createQrBatchThroughApi(admin, { runId, area: 'ALMACEN', quantity: 6, namespace: plan.fixtureNamespace, label: 'material inputs', journal, qrReadPage: processPage });
    const containerBatch = await h.createQrBatchThroughApi(admin, { runId, area: 'EXTRUSION', quantity: plan.containerCount, namespace: plan.fixtureNamespace, label: 'mix containers', journal, qrReadPage: processPage });
    const receipts = [];
    for (const [index, entry] of materials.materials.slice().sort((a,b) => Number(a.material.id) - Number(b.material.id)).entries()) {
      const quantity = recipe.items.find(row => row.materialId === Number(entry.material.id))?.quantity;
      check(quantity > 0, 'sealed ingredient quantity required');
      const receipt = await h.receiveMaterialThroughUi(admin, { runId, namespace: plan.fixtureNamespace, material: entry.material, unit: entry.unit,
        location: materials.receivingLocation, qrCode: materialBatch.tokens[index].code, batch: materialBatch.batch, token: materialBatch.tokens[index],
        quantity, receiptIndex: index + 1, journal, stockPage: stock });
      receipts.push({ ...receipt, internalCode: entry.material.internal_code });
    }
    const expectedMaterialQrCodes = await fulfillOrder({ admin, processPage, plan, receipts, areaId: supervisorMe.areaId, journal, notificationScope });
    const freshDetail = await h.apiGet(processPage, `/api/extrusion/formulas/${plan.formula.formulaId}`);
    const freshRecipe = h.buildRecipe(freshDetail, plan.formula, plan.references.materialIds);
    for (const item of freshRecipe.items) {
      const fifo = item.item.fifo_qrs || [];
      check(fifo.length === 1 && Number(fifo[0].amount) === item.quantity &&
        equalCode(fifo[0].qr_code, expectedMaterialQrCodes[item.materialId]), 'one exact fulfilled child WIP per material required');
    }
    const codes = containerBatch.tokens.map(token => token.code);
    const queuesBefore = queueSnapshot(h.records(await h.apiGet(processPage, '/api/extrusion/queue')), plan.extruderId);
    journal({ event: 'V7_QUEUE_SNAPSHOT_BEFORE', queues: queuesBefore });
    const mix = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: plan.formula, recipe: freshRecipe,
      containerQrCodes: codes, approver, actorUserId: supervisorMe.userId, sessionId: session.id, journal, runId, expectedMaterialQrCodes });
    const queuesAfter = queueSnapshot(h.records(await h.apiGet(processPage, '/api/extrusion/queue')), plan.extruderId);
    assertExistingQueuesUnchanged(queuesBefore, queuesAfter, mix.rows.map(row => row.id));
    journal({ event: 'V7_EXISTING_QUEUES_UNCHANGED', queues: queuesAfter });
    const traces = await Promise.all(codes.map(code => h.apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(code)}`)));
    const proof = verifyMixReadbacks({ plan, rows: mix.rows, traces, inputs: mix.inputs,
      sessionId: session.id, approverId: approver.userId, actorId: supervisorMe.userId, approval: mix.approval });
    await industrialGlobalSetup();
    journal({ event: 'RUN_VERIFIED', ...proof, guards: 60, approvalId: mix.approval.approval_id, source: 'APPLICATION_READBACK' });
  } catch (error) {
    if (journal) {
      journal({ event: 'RUN_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED' });
      try { await industrialGlobalSetup(); journal({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 }); }
      catch (gateError) { journal({ event: 'POST_GATE_FAILED', code: gateError.code || 'FAILED' }); }
    }
    throw error;
  } finally {
    await adminContext?.close(); await processContext?.close(); await stockContext?.close(); release();
  }
});
