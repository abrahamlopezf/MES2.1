'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const { createIndustrialQrBatch } = require('./run17-qr-batch-api.v1.cjs');
const { receiveMaterialThroughUi } = require('./run17-receipt-ui.v1.cjs');
const { assertRealRack } = require('./run17-real-rack-contract.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { readAndVerifyExtensionChainV3 } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');
const { activatePreparedQueueThroughUi } = require('./run12-13-17-queue-activation.v1.cjs');
const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');
const { sealedRun17Scenario } = require('./run17-sealed-scenario.v1.cjs');
const { assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const UI = 'http://127.0.0.1:5174';
const API = 'http://127.0.0.1:4001';
const store = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const norm = (v) => String(v || '').trim().toUpperCase();
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code: 'RUN17_PREPARATION_BLOCKED' }); }
function one(rows, predicate, label) { const matches = rows.filter(predicate); check(matches.length === 1, `Exactly one ${label} is required.`); return matches[0]; }

async function createRack(page, qrCode, journal) {
  await page.getByRole('button', { name: 'Crear rack con QR', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByTitle('Escanear QR virgen para el rack', { exact: true }).click();
  await h.fillManualScanner(page, qrCode);
  await expect(dialog.getByText(qrCode, { exact: true })).toBeVisible();
  // Synthetic capacity is within the visible UI range. One rack holds the
  // full 500 kg batch, avoiding allocation to unrelated racks during drain.
  await dialog.locator('#new-rack-capacity').fill('1000');
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_CREATE', qrCode });
  await h.performUiWrite(page, { pathname: '/api/extrusion/racks', label: 'RUN-17 rack',
    validatePayload: (p) => check(norm(p?.virgin_qr_code) === norm(qrCode) && Number(p.max_capacity) === 1000, 'Rack request mismatch.'),
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click() });
  const rack = one(h.records(await h.apiGet(page, '/api/extrusion/racks')), r => norm(r.qr_code) === norm(qrCode), 'created rack');
  check(Number(rack.current_quantity) === 0 && Number(rack.max_capacity) === 1000, 'Created rack is not empty.');
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_CREATE', rackId: rack.id, qrCode });
  return rack;
}

test('RUN-17 prepares one real TEST_ONLY rack through the industrial UI', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN17_PREP_VISIBLE !== '1', 'Explicit RUN-17 preparation required.');
  check(process.env.TRACEFLOW_RUN17_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-17', 'Exclusive reviewed RUN-17 lease required.');
  test.setTimeout(720000);
  h.assertProtectedStore();
  const release = h.acquireWriteLock();
  const contexts = [];
  try {
    const instance = readIndustrialExpectedInstanceId();
    const chain = readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: instance });
    const evidence = chain.document.extensionEvidence;
    const scenario = sealedRun17Scenario(chain);
    check(scenario.status === 'FIXTURE_ONLY_NOT_EXECUTED' && scenario.materialIds.length === 6 &&
      Number(scenario.formulaId) === Number(evidence.insertedRecordIds.formulaIds[3]) &&
      Number(scenario.scannedPtiProductId) === Number(evidence.insertedRecordIds.ptiProductIds[3]), 'Exact sealed RUN-17 catalog required.');
    await industrialGlobalSetup();
    const warehouse = h.loadActor('ADMIN_ALM', 'ALMACEN');
    const supervisor = h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const observer = h.loadActor('SUP_ALM', 'ALMACEN');
    const approver = h.loadMixApprover();
    for (let i = 0; i < 3; i++) contexts.push(await browser.newContext({ viewport: { width: 1365, height: 900 } }));
    const [admin, process, stock] = await Promise.all(contexts.map(c => c.newPage()));
    const health = await process.request.get(`${API}/api/health/test-target`);
    assertIndustrialTargetResponse(health.status(), await health.json(), instance);
    await h.loginVisible(admin, warehouse, 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(process, supervisor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, observer, 'SUP_ALM', 'ALMACEN');
    const actor = h.assertAuthMe(await h.apiGet(process, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
    assertSeparateApprover(approver, actor.userId);
    const session = await h.apiGet(process, '/api/extrusion/shifts/session/active');
    check(session?.status === 'ABIERTO' && !session.is_expired && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === actor.userId, 'An open shift owned by this supervisor is required.');
    const plan = { runId: 'RUN-17', fixtureNamespace: scenario.fixtureNamespace,
      materialNamespace: evidence.fixtureCatalog.run06.fixtureNamespace, extruderId: sealedRun06Machines(chain).sourceExtruderId,
      references: { materialIds: scenario.materialIds } };
    const formula = { formulaId: scenario.formulaId, formulaCode: scenario.formulaCode, ptiProductId: scenario.scannedPtiProductId, color: 'AZUL' };
    const [materials, details, ptis, queues, racks] = await Promise.all([
      h.preflightMaterialReceivability(admin, plan, stock, chain, process), h.apiGet(process, `/api/extrusion/formulas/${Number(formula.formulaId)}`),
      h.apiGet(process, '/api/extrusion/pti-products?is_active=true'), h.apiGet(process, '/api/extrusion/queue'), h.apiGet(process, '/api/extrusion/racks'),
    ]);
    const pti = one(h.records(ptis), r => Number(r.id) === Number(scenario.scannedPtiProductId) && r.code === scenario.scannedPtiCode &&
      Number(r.formula_id) === Number(scenario.formulaId) && r.is_active === true, 'sealed scanned PTI');
    check(pti.color === 'AZUL' && Number(pti.unit_weight_kg) === 0.5 && Number(pti.empty_spool_weight_kg) === 0.05 &&
      pti.unit_weight_includes_spool_tare === false, 'Sealed PTI weight profile changed.');
    const group = one(h.records(queues), g => Number(g.machine?.id) === Number(plan.extruderId), 'source machine');
    check(!group.active && !(group.waiting || []).length && !(group.paused || []).length, 'Source machine must be empty.');
    check(!h.records(racks).some(r => !r.custody_shift_session_id && Number(r.current_quantity || 0) === 0 && r.status === 'VACIO'),
      'Unbound empty racks prevent isolated allocation.');
    const recipe = h.buildRecipe(details, formula, plan.references.materialIds);
    check(details.all_materials_available !== true, 'Dedicated materials must start empty.');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(store, `run17-preparation.v1.${scenario.executionKey}.journal.jsonl`), {
      event: 'PREFLIGHT_VERIFIED', runId: 'RUN-17', namespace: plan.fixtureNamespace, instance, chainSha256: chain.fileSha256,
      supervisorUserId: actor.userId, shiftSessionId: session.id, guards: 60, testOnly: true });
    const materialBatch = await createIndustrialQrBatch({ warehousePage: admin, processPage: process, runId: 'RUN-17',
      area: 'ALMACEN', quantity: 6, namespace: plan.fixtureNamespace, label: 'material inputs', journal });
    const mixBatch = await createIndustrialQrBatch({ warehousePage: admin, processPage: process, runId: 'RUN-17',
      area: 'EXTRUSION', quantity: 1, namespace: plan.fixtureNamespace, label: 'mix container', journal });
    const rackBatch = await createIndustrialQrBatch({ warehousePage: admin, processPage: process, runId: 'RUN-17',
      area: 'EXTRUSION', quantity: 1, namespace: plan.fixtureNamespace, label: 'PTI rack', journal });
    const receipts = [];
    for (const [index, entry] of materials.materials.entries()) {
      const token = materialBatch.tokens[index];
      const amount = recipe.items.find(r => r.materialId === Number(entry.material.id))?.quantity;
      check(amount > 0, 'Missing sealed recipe quantity.');
      const receipt = await receiveMaterialThroughUi(admin, { namespace: plan.fixtureNamespace, material: entry.material, unit: entry.unit,
        location: materials.receivingLocation, qrCode: token.code, batch: materialBatch.batch, token, quantity: amount,
        receiptIndex: index + 1, journal, stockPage: stock, runId: 'RUN-17' });
      receipts.push({ ...receipt, internalCode: entry.material.internal_code });
    }
    const qrCodes = await fulfillOrder({ admin, processPage: process, plan, receipts, areaId: actor.areaId, journal });
    const queuedMix = await h.mixThroughVisibleUi(process, { scenario: plan, formula, recipe, containerQr: mixBatch.tokens[0].code,
      approver, actorUserId: actor.userId, sessionId: session.id, journal, runId: 'RUN-17', expectedMaterialQrCodes: qrCodes });
    const activeRow = await activatePreparedQueueThroughUi(process, { runId: 'RUN-17', queue: queuedMix.row,
      extruderId: plan.extruderId, formulaId: formula.formulaId, sessionId: session.id, journal });
    check(activeRow.status === 'ACTIVA', 'The exact prepared mixture must be active before rack ingress.');
    await process.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    await expect(process.getByText(scenario.scannedPtiCode, { exact: false })).toBeVisible();
    await process.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await process.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill('100');
    const rack = await createRack(process, rackBatch.tokens[0].code, journal);
    assertIsolatedRackAllocation({ racks: h.records(await h.apiGet(process, '/api/extrusion/racks')), fixtureRackIds: [rack.id],
      ptiProductId: pti.id, shiftSessionId: session.id });
    await process.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
    await process.getByLabel('Merma / Scrap Operativo Estimado (Kg)').fill('0');
    await process.getByPlaceholder('Ej. natural, azul, negro').fill('AZUL');
    await process.getByPlaceholder('Observaciones de empaque, lote o turno...').fill(`[${plan.fixtureNamespace}] TEST_ONLY RUN-17 synthetic 100 pieces`);
    journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS', rackId: rack.id, pieces: 100 });
    const ingress = await h.performUiWrite(process, { pathname: '/api/extrusion/rack/scan', label: 'RUN-17 rack ingress',
      validatePayload: p => check(Number(p.pti_material_id) === Number(pti.id) && Number(p.extruder_id) === Number(plan.extruderId) &&
        Number(p.quantity) === 100 && Number(p.estimated_scrap_weight_kg || 0) === 0 && String(p.notes).includes(plan.fixtureNamespace), 'Ingress request mismatch.'),
      action: () => process.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click() });
    const entry = ingress.body?.data?.production_entry;
    check(Number(entry?.rack_id) === Number(rack.id) && Number(entry.pti_product_id) === Number(pti.id) &&
      Number(entry.pieces) === 100 && Number(entry.net_weight_kg) === 50, 'Production entry differs from 100 × 0.5 kg.');
    const finalRack = one(h.records(await h.apiGet(process, '/api/extrusion/racks')), r => Number(r.id) === Number(rack.id), 'filled rack');
    const trace = await h.apiGet(process, `/api/traceability/scan/${encodeURIComponent(rackBatch.tokens[0].code)}`);
    const qr = one(h.records(await h.apiGet(process, `/api/qr/codes?search=${encodeURIComponent(rackBatch.tokens[0].code)}&limit=500`)),
      r => r.qr_code === rackBatch.tokens[0].code, 'rack QR');
    const [looms, boms] = await Promise.all([h.apiGet(process, '/api/telares/looms'), h.apiGet(process, '/api/telares/boms')]);
    const loom = one(h.records(looms), r => Number(r.id) === Number(scenario.loomId), 'sealed loom');
    const bom = one(h.records(boms), r => Number(r.id) === Number(scenario.bomId), 'sealed BOM');
    const compatiblePti = one(h.records(ptis), r => Number(r.id) === Number(scenario.compatiblePtiProductId), 'control PTI');
    const binding = assertRealRack({ scenario, rack: finalRack, loom, bom, scannedPti: pti, compatiblePti, qr,
      batch: rackBatch.batch, trace, productionEntry: entry });
    await industrialGlobalSetup();
    const document = { runId: 'RUN-17', testOnly: true, instance, chainSha256: chain.fileSha256, namespace: plan.fixtureNamespace,
      ...binding, productionEntry: entry, batch: rackBatch.batch, supervisorUserId: actor.userId, shiftSessionId: Number(session.id) };
    const file = path.join(store, `run17-real-rack-binding.v1.${scenario.executionKey}.json`);
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(document, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    journal({ event: 'REAL_RACK_BINDING_WRITTEN', rackId: binding.rackId, qrId: binding.qrId, productionEntryId: entry.id });
  } finally { for (const context of contexts) await context.close(); release(); }
});
