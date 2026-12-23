'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('@playwright/test');
const { h, check, norm, STORE, API, industrialGlobalSetup } = require('./run01-loom.v5.cjs');
const { bindAlternateRun09, readAlternateChain } = require('./run09-alternate-sealed-source.v1.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-run09-15.v2.cjs');
const contract = require('./run09-rack-change-contract.v1.cjs');
const { receiveRun09 } = require('./run09-receipt-ui.v2.cjs');
const { scopeFor, assertOdcCaptureReady } = require('./industrial-odc-notification-proof.v1.cjs');
const { TARGET_IDENTITY, assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { readRows, assertEmptyStock, assertNoForeignEligibleRacks } = require('./run09-ui-preconditions.v1.cjs');
const { activateQueueThroughUi } = require('./run07-queue-activation-ui.v1.cjs');
function writeOnce(name, value) {
  const file = path.join(STORE, name), fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
test('RUN-09 alternate sealed source on EXT-04', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN09_ALTERNATE_PREP !== '1', 'Explicit alternate opt-in required.');
  check(process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-09' &&
    process.env.TRACEFLOW_RUN09_ALTERNATE_REVIEWED === '1', 'exclusive review required');
  const instanceId = readIndustrialExpectedInstanceId();
  const chain = readAlternateChain(instanceId), e = chain.document.extensionEvidence;
  const s = { ...e.scenarios.run06, extruderId: Number(e.references.destinationExtruderId) };
  const executionKey = e.references.executionKey, namespace = 'TEST_ONLY:TF-RUN-09-' + executionKey;
  const sourceName = 'run09-rack-source.v1.json', bindingName = 'run09-rack-binding.v1.json';
  check(!fs.existsSync(path.join(STORE, sourceName)) && !fs.existsSync(path.join(STORE, bindingName)), 'existing source requires review');
  const release = h.acquireWriteLock(), contexts = [];
  try {
    await industrialGlobalSetup();
    const make = async () => { const c = await browser.newContext({ serviceWorkers: 'block' }); contexts.push(c); return c.newPage(); };
    const admin = await make(), processPage = await make(), stock = await make();
    const health = await processPage.request.get(API + '/api/health/test-target');
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    await h.loginVisible(admin, h.loadActor('ADMIN_ALM', 'ALMACEN'), 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(processPage, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, h.loadActor('SUP_ALM', 'ALMACEN'), 'SUP_ALM', 'ALMACEN');
    const me = h.assertAuthMe(await h.apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION',
      ['extrusion.formulas.manage', 'qr.read']);
    const approver = h.loadMixApprover(); assertSeparateApprover(approver, me.userId);
    const [session, queues, materialsData, units, locations, areas, batches, formula, ptis, existingRacks] = await Promise.all([
      h.apiGet(processPage, '/api/extrusion/shifts/session/active'), h.apiGet(processPage, '/api/extrusion/queue'),
      h.apiGet(admin, '/api/materials?pageSize=10000'), h.apiGet(admin, '/api/material-units?pageSize=10000'),
      h.apiGet(admin, '/api/locations?pageSize=10000'), h.apiGet(processPage, '/api/areas'), h.apiGet(processPage, '/api/qr/batches?limit=500'),
      h.apiGet(processPage, '/api/extrusion/formulas/' + s.formulaId), h.apiGet(processPage, '/api/extrusion/pti-products?is_active=true'),
      h.apiGet(processPage, '/api/extrusion/racks') ]);
    check(session?.status === 'ABIERTO' && !session.is_expired && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === me.userId, 'owned live shift required');
    const queueGroups = h.records(queues);
    const machine = queueGroups.find(q => Number(q.machine?.id) === s.extruderId);
    check(machine && !machine.active && !machine.waiting?.length && !machine.paused?.length, 'idle exact extruder required');
    check(!h.records(batches).some(b => String(b.notes || '').includes(namespace)), 'namespace already used');
    const materials = s.materialIds.map(id => h.records(materialsData).find(m => Number(m.id) === id));
    const pti = h.records(ptis).find(p => Number(p.id) === s.ptiProductId);
    check(materials.every(m => m?.is_active === true && String(m.internal_code || '').includes('TEST-ONLY')), 'six active synthetic materials required');
    const formulaRef = { formulaId: s.formulaId, formulaCode: s.formulaCode, ptiProductId: s.ptiProductId, color: 'AZUL' };
    const recipe = h.buildRecipe(formula, formulaRef, s.materialIds);
    const notificationScope = scopeFor({ namespace, actorId: me.userId, recipe });
    await assertOdcCaptureReady(processPage, notificationScope, instanceId);
    const location = h.records(locations).find(l => norm(l.code) === 'TEST_ONLY_QA_RECEIVING' && l.is_active);
    const area = h.records(areas).find(a => norm(a.code) === 'ALMACEN' && a.is_active);
    check(location && area && Number(location.area_id || location.area?.id) === Number(area.id), 'TEST_ONLY receiving location required');
    assertNoForeignEligibleRacks(readRows(existingRacks), session.id, s.ptiProductId);
    const rows = [], stockReadback = [];
    for (const material of materials) {
      const unit = h.records(units).find(u => Number(u.id) === Number(material.base_unit_id || material.base_unit?.id) && norm(u.code) === 'KG' && u.is_active);
      const [lotData, inventoryData] = await Promise.all([
        h.apiGet(stock, '/api/warehouse/inventory/' + material.id + '/lotes'),
        h.apiGet(stock, '/api/warehouse/inventory?limit=1000&offset=0&material_id=' + material.id) ]);
      check(unit, 'exact active KG unit required');
      const lots = readRows(lotData), inventory = readRows(inventoryData);
      check(inventoryData?.offset === 0 && Number(inventoryData.total) === inventory.length,
        'complete inventory page required');
      assertEmptyStock(material.id, lots, inventory);
      stockReadback.push({ materialId: Number(material.id), lots, inventory });
      rows.push({ material, unit, quantity: recipe.items.find(r => r.materialId === Number(material.id))?.quantity });
    }
    bindAlternateRun09({ chain, executionKey, exclusiveLease: process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE,
      live: { machine: machine.machine, queue: machine, formula, pti, queueGroups, stock: stockReadback,
        completeStockReadback: true, completeQueueReadback: true } });
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, 'run09-alternate-preparation.v1.' + executionKey + '.journal.jsonl'),
      { event: 'PREFLIGHT_VERIFIED', namespace, instanceId, chainSha256: chain.fileSha256, guards: 60 });
    const qrBatch = (area, quantity, label) => createIndustrialQrBatch({ warehousePage: admin, processPage,
      area, quantity, label, namespace, runId: 'RUN-09', journal });
    const inputs = await qrBatch('ALMACEN', 6, 'material inputs');
    const containers = await qrBatch('EXTRUSION', 2, 'mix containers');
    const racks = await qrBatch('EXTRUSION', 2, 'drain racks');
    const receipts = [];
    for (const [index, row] of rows.entries()) {
      const token = inputs.tokens[index];
      const receipt = await receiveRun09(admin, { namespace, material: row.material, unit: row.unit, location,
        batch: inputs.batch, token, quantity: row.quantity, index: index + 1, journal, stock });
      receipts.push({ ...receipt, internalCode: row.material.internal_code });
    }
    const plan = { runId: 'RUN-09', fixtureNamespace: namespace, extruderId: s.extruderId, references: { materialIds: s.materialIds } };
    const children = await fulfillOrder({ admin, processPage, plan, receipts, areaId: me.areaId, journal, notificationScope });
    const mix = await h.mixThroughVisibleUi(processPage, { scenario: plan, formula: formulaRef, recipe,
      containerQrCodes: containers.tokens.map(t => t.code), approver, actorUserId: me.userId, sessionId: session.id,
      journal, runId: 'RUN-09', expectedMaterialQrCodes: children });
    const first = mix.rows[0], second = mix.rows[1];
    check(Number(first.container_remaining_quantity_kg) === 250 && Number(second.container_remaining_quantity_kg) === 250, 'split mismatch');
    const live = h.records(await h.apiGet(processPage, '/api/extrusion/queue')).find(g => Number(g.machine?.id) === s.extruderId);
    check(live && !live.active && !live.paused?.length && live.waiting?.length === 2 &&
      live.waiting.every(q => mix.rows.some(r => Number(r.id) === Number(q.id))) &&
      Number(live.waiting[0].id) === Number(first.id), 'only the first owned queue may be activated');
    await activateQueueThroughUi(processPage, { queue: first, scenario: { extruderId: s.extruderId,
      source: { formulaId: s.formulaId } }, sessionId: session.id, journal });
    const group = h.records(await h.apiGet(processPage, '/api/extrusion/queue')).find(g => Number(g.machine?.id) === s.extruderId);
    check(Number(group?.active?.id) === Number(first.id) && Number(group.active.container_remaining_quantity_kg) === 250 &&
      (group.waiting || []).every(q => Number(q.id) === Number(second.id)), 'active queue readback mismatch');
    const evidence = { namespace, testOnly: true, transport: 'APPROVED_UI', operation: 'EXTRUSION_MIX',
      queueId: Number(first.id), mixtureQr: first.consumption_order_qr_id, chainSha256: chain.fileSha256,
      approvalId: mix.approval.approval_id, secondQueueId: Number(second.id) };
    const binding = { format: 'traceflow-run09-rack-v1', status: 'SOURCE_READBACK_VERIFIED', testOnly: true,
      executionKey, namespace, target: { ...TARGET_IDENTITY, instanceId }, queueId: Number(first.id),
      shiftSessionId: Number(session.id), extruderId: s.extruderId, ptiProductId: s.ptiProductId, ptiCode: s.ptiCode,
      color: 'AZUL', mixtureQr: first.consumption_order_qr_id, batchId: Number(racks.batch.id),
      tokens: racks.tokens.map(t => ({ id: Number(t.id), code: t.code })), sourceEvidenceSha256: contract.hash(evidence) };
    contract.verifySource({ binding, evidence, expectedInstanceId: instanceId });
    await industrialGlobalSetup();
    writeOnce(sourceName, evidence); writeOnce(bindingName, binding);
    journal({ event: 'RUN09_SOURCE_VERIFIED', queueId: Number(first.id), batchId: Number(racks.batch.id), guards: 60 });
  } finally { for (const c of contexts) await c.close(); release(); }
});
