'use strict';

// Opt-in, serialized visible preparation. No SQL or direct mutation requests.
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const binding = require('./run06-transfer-binding.v3.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const run07 = require('./run07-production-change.visible.v5.cjs');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');
const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const WORKSPACE = path.resolve(__dirname, '../..');
const API = 'http://127.0.0.1:4001';
const DEST = path.join(STORE, 'run06-transfer-binding.v3.json');
function check(ok, message) { if (!ok) throw new Error(`RUN-06 preparation refused: ${message}`); }

test('RUN-06 v3 prepares the sealed waiting mixture through visible UI', async ({ browser }) => {
  test.setTimeout(600000);
  test.skip(process.env.TRACEFLOW_RUN06_PREP_VISIBLE !== '1', 'Preparation requires explicit opt-in.');
  check(process.env.TRACEFLOW_RUN06_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-06', 'review and exclusive RUN-06 lease required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL);
  const chain = extension.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  const s = binding.scenarioFor(chain);
  check(chain.chainVersion === 3 && chain.document.extensionEvidence.guards.before === 60 &&
    chain.document.extensionEvidence.guards.after === 60 && s.status === 'FIXTURE_ONLY_NOT_EXECUTED' && s.outputColor === 'AZUL', 'sealed v3 contract required');
  check(!fs.existsSync(DEST), 'binding already exists; inspect persisted state before retry');
  const predecessor = JSON.parse(h.protectedRead(path.join(STORE, 'run07-production-change-binding.v5.json'), STORE, 'RUN-07 v5 predecessor binding'));
  run07.assertBinding(predecessor, instanceId, chain);
  const release = h.acquireWriteLock();
  let adminContext, processContext, stockContext;
  try {
    await industrialGlobalSetup();
    const warehouse = h.loadActor('ADMIN_ALM', 'ALMACEN');
    const stockActor = h.loadActor('SUP_ALM', 'ALMACEN');
    const supervisor = h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const approver = h.loadMixApprover();
    adminContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    processContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    stockContext = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const admin = await adminContext.newPage();
    const process = await processContext.newPage();
    const stock = await stockContext.newPage();
    const response = await process.request.get(`${API}/api/health/test-target`);
    const target = assertIndustrialTargetResponse(response.status(), await response.json(), instanceId);
    await h.loginVisible(admin, warehouse, 'ADMIN_ALM', 'ALMACEN');
    await h.loginVisible(process, supervisor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(stock, stockActor, 'SUP_ALM', 'ALMACEN');
    const adminMe = h.assertAuthMe(await h.apiGet(admin, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
    check(['qr.generate', 'qr.create'].some((permission) => adminMe.permissions.includes(permission)), 'warehouse QR generation permission required');
    const supervisorMe = h.assertAuthMe(await h.apiGet(process, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage','qr.read']);
    const stockAuth = validateWarehouseObserverIdentity(200, await h.apiGet(stock, '/api/auth/me'), adminMe.areaId);
    check(stockAuth.valid, `warehouse read-only observer invalid (${stockAuth.reason})`);
    const session = await h.apiGet(process, '/api/extrusion/shifts/session/active');
    check(session?.status === 'ABIERTO' && session.is_expired !== true && !session.handoff_ready_at &&
      Number(session.supervisor_id || session.supervisor?.id) === supervisorMe.userId, 'active owned shift required');
    const scenario = { runId: 'RUN-06', fixtureNamespace: s.fixtureNamespace, extruderId: s.sourceExtruderId,
      references: { materialIds: chain.document.extensionEvidence.scenarios.run06.materialIds || chain.document.extensionEvidence.insertedRecordIds.materialIds.slice(0,6) } };
    const formula = { formulaId: s.formulaId, formulaCode: s.formulaCode, ptiProductId: s.ptiProductId, ptiCode: s.ptiCode, color: 'AZUL' };
    const [groups, machines, detail, ptis, materials] = await Promise.all([
      h.apiGet(process, '/api/extrusion/queue'), h.apiGet(process, '/api/extrusion/machines'),
      h.apiGet(process, `/api/extrusion/formulas/${Number(s.formulaId)}`), h.apiGet(process, '/api/extrusion/pti-products?is_active=true'),
      h.preflightMaterialReceivability(admin, scenario, stock, chain, process),
    ]);
    binding.assertFreshRun06Materials(materials.materials);
    const group = h.records(groups).find((g) => Number(g.machine?.id) === Number(s.sourceExtruderId));
    const dest = h.records(groups).find((g) => Number(g.machine?.id) === Number(s.destinationExtruderId));
    check(group?.active && Number(group.active.id) === Number(predecessor.references.waitingQueue.id) &&
      Number(group.active.formula_id) === Number(predecessor.references.targetFormula.id) &&
      !(group.waiting || []).length && !(group.paused || []).length && dest && !dest.active && !(dest.waiting || []).length && !(dest.paused || []).length,
    'RUN-07 must have completed and its sealed B must be the sole active predecessor; source/destination must have no unrelated work');
    check(h.records(machines).some((m) => Number(m.id) === Number(s.sourceExtruderId) && m.code === 'EXT-02' && m.is_active === true) &&
      h.records(machines).some((m) => Number(m.id) === Number(s.destinationExtruderId) && m.code === 'EXT-04' && m.is_active === true), 'exact active machines required');
    const pti = h.records(ptis).find((p) => Number(p.id) === Number(s.ptiProductId) && p.code === s.ptiCode &&
      Number(p.formula_id) === Number(s.formulaId) && p.is_active === true && p.color === 'AZUL');
    check(pti, 'sealed blue PTI required');
    const recipe = h.buildRecipe(detail, formula, scenario.references.materialIds);
    check(detail.all_materials_available !== true, 'dedicated material stock must be empty before receiving');
    await industrialGlobalSetup();
    const journal = h.createProtectedJournal(path.join(STORE, `run06-prep.v3.${chain.fileSha256}.journal.jsonl`), {
      event: 'PREFLIGHT_VERIFIED', runId: 'RUN-06', testOnly: true, instanceId, chainSha256: chain.fileSha256,
      namespace: s.fixtureNamespace, guards: 60, adminUserId: adminMe.userId,
      supervisorUserId: supervisorMe.userId, shiftSessionId: Number(session.id),
    });
    const materialBatch = await h.createQrBatchThroughApi(admin, { area: 'ALMACEN', quantity: 6, namespace: s.fixtureNamespace, label: 'material inputs', journal, qrReadPage: process });
    const containerBatch = await h.createQrBatchThroughApi(admin, { area: 'EXTRUSION', quantity: 1, namespace: s.fixtureNamespace, label: 'mix container', journal, qrReadPage: process });
    const rows = materials.materials.slice().sort((a,b) => Number(a.material.id) - Number(b.material.id));
    const tokens = materialBatch.tokens.slice().sort((a,b) => a.code.localeCompare(b.code));
    const receipts = [];
    for (const [i, row] of rows.entries()) {
      const amount = recipe.items.find((r) => r.materialId === Number(row.material.id))?.quantity;
      check(amount > 0, 'missing sealed ingredient quantity');
      const receipt = await h.receiveMaterialThroughUi(admin, { namespace: s.fixtureNamespace, material: row.material, unit: row.unit,
        location: materials.receivingLocation, qrCode: tokens[i].code, batch: materialBatch.batch, token: tokens[i],
        quantity: amount, receiptIndex: i + 1, journal, stockPage: stock });
      receipts.push({ ...receipt, internalCode: row.material.internal_code });
    }
    const expectedMaterialQrCodes = await fulfillOrder({ admin, processPage: process, plan: scenario, receipts, areaId: supervisorMe.areaId, journal });
    const mix = await h.mixThroughVisibleUi(process, { scenario, formula, recipe, containerQr: containerBatch.tokens[0].code,
      approver, actorUserId: supervisorMe.userId, sessionId: session.id, journal, expectedMaterialQrCodes });
    check(mix.status === 'EN_ESPERA' && mix.rows.length === 1 && mix.rows[0].status === 'EN_ESPERA',
      'prepared mix did not enter waiting queue; inspect state before retry');
    const [queueGroups, batch, balance] = await Promise.all([
      h.apiGet(process, '/api/extrusion/queue'), h.apiGet(process, `/api/qr/batches/${Number(containerBatch.batch.id)}`),
      h.apiGet(process, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`),
    ]);
    const result = binding.buildBinding({ chain, instanceId, target, session, queueGroups: h.records(queueGroups), batch, balance });
    await industrialGlobalSetup();
    const latest = extension.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId: instanceId });
    check(latest.fileSha256 === chain.fileSha256, 'sealed chain changed during preparation');
    binding.writeBindingOnce(result, { storeDirectory: STORE, candidateFile: DEST, workspaceRoot: WORKSPACE });
    journal({ event: 'BINDING_SEALED', queueId: result.references.queueId, preparationId: result.references.preparationId,
      qrCodeId: result.references.qrCodeId, guards: 60, fingerprintV3: result.fingerprintV3 });
  } finally {
    await adminContext?.close();
    await processContext?.close();
    await stockContext?.close();
    release();
  }
});
