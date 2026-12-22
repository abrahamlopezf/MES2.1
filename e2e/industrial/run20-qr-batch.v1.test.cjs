'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const qr = require('./run20-qr-batch.v1.cjs');
const planContract = require('../../backend/src/scripts/qa-industrial-admin/run20-source-fixture-contract.v2.cjs');
const baselineExtension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { MASTER_DATA_TABLES, HISTORICAL_BASELINE_REFERENCE } = require('../../backend/src/scripts/master-data-fingerprint');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const instanceId = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const v7FileSha = 'b'.repeat(64);
function snapshot(version, total, globalSha) {
  const counts = Array.from({ length: MASTER_DATA_TABLES.length }, (_, i) => i === 0 ? total - MASTER_DATA_TABLES.length + 1 : 1);
  return { fingerprintVersion: version, masterTablesEvaluated: MASTER_DATA_TABLES.length, totalMasterRows: total,
    globalMasterDataSha256: globalSha, tables: MASTER_DATA_TABLES.map((table, i) => ({ table: table.table,
      rowCount: counts[i], sha256: 'a'.repeat(64), rowHashes: Array.from({ length: counts[i] }, () => 'c'.repeat(64)) })) };
}
function makePlan() {
  const historicalBefore = snapshot(2, planContract.V8_TRANSITION_SNAPSHOT.beforeRowCount, '1'.repeat(64));
  const historicalAfter = snapshot(2, planContract.V8_TRANSITION_SNAPSHOT.afterRowCount, '2'.repeat(64));
  const operationalBefore = snapshot(3, planContract.V8_TRANSITION_SNAPSHOT.beforeRowCount, '3'.repeat(64));
  const operationalAfter = snapshot(3, planContract.V8_OPERATIONAL.rowCount, planContract.V8_OPERATIONAL.sha256);
  const v7 = { fileSha256: v7FileSha, document: { version: 7 } };
  const document = baselineExtension.sealExtension({ format: 'traceflow-run12-fixture-extension', version: 8, status: 'SEALED',
    parentFileSha256: v7FileSha, target: { ...TARGET_IDENTITY, instanceId },
    before: { historicalV2: historicalBefore, operationalV3: operationalBefore },
    after: { historicalV2: historicalAfter, operationalV3: operationalAfter },
    catalog: { formulaCode: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', ptiCode: 'TEST_ONLY_V8_PTI_0123456789AB' },
    inserted: { formulas: [{ id: 801, code: 'F-EXT-CUSTOM-TESTONLY-V8-0123456789AB', is_active: true }],
      pti_products: [{ id: 802, code: 'TEST_ONLY_V8_PTI_0123456789AB', formula_id: 801, is_active: true }] },
    guards: { before: 60, after: 60 }, transaction: { isolation: 'SERIALIZABLE', insertOnly: true, existingRowsChanged: false } });
  const parent = { fileSha256: planContract.V8_PARENT_FILE_SHA256, document, parent: v7 };
  const historical = snapshot(2, planContract.HISTORICAL.rowCount, planContract.HISTORICAL.sha256);
  historical.database = TARGET_IDENTITY.database;
  const live = { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', ...TARGET_IDENTITY, instanceId,
    operationalFingerprint: planContract.V8_OPERATIONAL.sha256, fingerprintMatchesParent: true,
    historicalRowCount: planContract.HISTORICAL.rowCount, historicalSha256: planContract.HISTORICAL.sha256,
    guardsActive: true, guardCount: 60, activeLaminadoSpecificationCount: 0, activeQueueOrMachineWritesAllowed: false,
    machineQueueSnapshot: { readOnly: true, writesAllowed: false, noWritesPlanned: true, sha256: 'd'.repeat(64) },
    machineQueueSnapshotAfter: { sha256: 'd'.repeat(64) } };
  return planContract.buildPlan(parent, live, { baseline: historical, fileSha256: HISTORICAL_BASELINE_REFERENCE.fileSha256 });
}

const expectedActors = () => ({ globalActor: { username: 'qa_run20_global', role: 'ADMIN_GENERAL' },
  warehouseActor: { username: 'qa_run20_warehouse', role: 'ADMIN_ALM' } });
const areas = [
  { id: 3, code: 'TELARES', is_active: true },
  { id: 9, code: 'ALMACEN', is_active: true },
  { id: 4, code: 'LAMINADO', is_active: true },
];
const actors = {
  global: { id: 31, username: 'qa_run20_global', role: { code: 'ADMIN_GENERAL' }, area: null, permissions: ['qr.generate', 'qr.read'] },
  warehouse: { id: 32, username: 'qa_run20_warehouse', role: { code: 'ADMIN_ALM' },
    area: { id: 9, code: 'ALMACEN' }, permissions: ['qr.read'] },
};

function mockRequest({ creatorRole = 'ADMIN_GENERAL', warehousePermission = true, existingNotes = [], failPostAt = 0 } = {}) {
  const requests = [];
  const batches = new Map();
  let postCalls = 0;
  const request = async (actor, method, route, body) => {
    requests.push({ actor, method, route, body });
    if (route === '/api/health/test-target') return { status: 200, body: { data: { verified: true, ...TARGET_IDENTITY, instanceId } } };
    if (route === '/api/auth/me') {
      const user = actor === 'global' ? { ...actors.global, role: { code: creatorRole } } :
        { ...actors.warehouse, permissions: warehousePermission ? ['qr.read'] : [] };
      return { status: 200, body: { success: true, data: user } };
    }
    if (route === '/api/areas') return { status: 200, body: { success: true, data: areas } };
    if (route === '/api/qr/batches?limit=500&offset=0') return { status: 200,
      body: { success: true, data: { items: existingNotes.map((notes, i) => ({ id: 100 + i, notes })), total: existingNotes.length } } };
    if (method === 'POST' && route === '/api/qr/batches') {
      postCalls += 1;
      if (postCalls === failPostAt) throw new Error('offline uncertain POST result');
      const spec = qr.BATCH_SPECS.find((item) => item.area === body.area_code);
      const area = areas.find((row) => row.code === spec.area);
      const id = 500 + postCalls;
      const firstSerial = postCalls === 1 ? 1 : postCalls === 2 ? 2 : 3;
      const tokens = Array.from({ length: spec.quantity }, (_, i) => ({ qrCodeId: id * 10 + i,
        industrialCode: `${spec.prefix}-${String(firstSerial + i).padStart(9, '0')}`, status: 'UNASSIGNED',
        is_active: true, batch_id: id, assigned_area_id: area.id, batch_assigned_area_id: area.id }));
      const batch = { id, batch_code: `BATCH-${id}`, quantity: spec.quantity, notes: body.notes, created_by: actors.global.id,
        assigned_area: area };
      batches.set(id, { batch, tokens });
      return { status: 201, body: { success: true, data: { batch } } };
    }
    const detail = /^\/api\/qr\/batches\/(\d+)$/.exec(route);
    if (detail) {
      const found = batches.get(Number(detail[1]));
      return { status: found ? 200 : 404, body: found ? { success: true, data: { ...found.batch,
        available_quantity: found.tokens.length, tokens: found.tokens } } : { success: false } };
    }
    if (route === '/api/identity-requests/available-codes?limit=500&offset=0') {
      const items = [...batches.values()].flatMap(({ tokens }) => tokens);
      return { status: 200, body: { success: true, data: { items, total: items.length } } };
    }
    throw new Error(`Unexpected offline request ${method} ${route}`);
  };
  return { request, requests, batches };
}

test('RUN-20 QR plans bind exactly TELARES source, ALMACEN WIP, and two LAMINADO output labels', () => {
  const p = makePlan();
  const specs = qr.buildRun20QrBatchPayloads(p, instanceId);
  assert.deepEqual(specs.map(({ kind, area, prefix, quantity }) => ({ kind, area, prefix, quantity })), [
    { kind: 'sourceRoll', area: 'TELARES', prefix: 'CON', quantity: 1 },
    { kind: 'recipeWip', area: 'ALMACEN', prefix: 'ALM', quantity: 1 },
    { kind: 'outputs', area: 'LAMINADO', prefix: 'LAM', quantity: 2 },
  ]);
  assert.equal(new Set(specs.map((spec) => spec.payload.notes)).size, 3);
  assert.ok(specs.every((spec) => spec.payload.notes.startsWith(`[${p.namespace}:QR-`)));
  assert.throws(() => qr.buildRun20QrBatchPayloads({ ...p, fixtureValues: { ...p.fixtureValues,
    recipeWip: { ...p.fixtureValues.recipeWip, qrRef: 'OTHER' } } }, instanceId), { code: 'RUN20_PLAN_INVALID' });
});

test('RUN-20 flow verifies exact roles and persists/readbacks only the three scoped batches', async () => {
  const p = makePlan(); const { request, requests } = mockRequest(); const events = [];
  const result = await qr.performRun20QrBatches({ request, plan: p, expectedInstanceId: instanceId,
    ...expectedActors(), journal: async (event) => events.push(event) });
  assert.equal(result.testOnly, true);
  assert.equal(result.sourceRoll.qrCode, 'CON-000000001');
  assert.equal(result.recipeWip.qrCode, 'ALM-000000002');
  assert.deepEqual(result.outputs.map((item) => item.qrCode), ['LAM-000000003', 'LAM-000000004']);
  assert.equal(requests.filter((item) => item.method === 'POST').length, 3);
  assert.equal(events.filter((item) => item.event === 'QR_BATCH_DISPATCH_ARMED').length, 3);
  assert.equal(events.filter((item) => item.event === 'QR_BATCH_READBACK_VERIFIED').length, 3);
  assert.deepEqual(events.filter((item) => item.event === 'QR_BATCH_DISPATCH_ARMED').map((item) => item.area),
    ['TELARES', 'ALMACEN', 'LAMINADO']);
});

test('RUN-20 refuses writes on unverified actor, duplicate namespace, or failed readback', async (t) => {
  const p = makePlan();
  const scenarios = [
    { name: 'global creator role', options: { creatorRole: 'ADMIN_ALM' } },
    { name: 'warehouse reader permission', options: { warehousePermission: false } },
    { name: 'preexisting TEST_ONLY namespace', options: { existingNotes: [`[${p.namespace}:QR-SOURCE-TELARES] TEST_ONLY RUN-20 TELARES source roll label`] } },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const { request, requests } = mockRequest(scenario.options);
    await assert.rejects(qr.performRun20QrBatches({ request, plan: p, expectedInstanceId: instanceId,
      ...expectedActors(), journal: async () => {} }));
    assert.equal(requests.filter((item) => item.method === 'POST').length, 0);
  });
  await t.test('uncertain second POST is never retried and third is not dispatched', async () => {
    const { request, requests } = mockRequest({ failPostAt: 2 });
    await assert.rejects(qr.performRun20QrBatches({ request, plan: p, expectedInstanceId: instanceId,
      ...expectedActors(), journal: async () => {} }), { code: 'RUN20_QR_POST_OUTCOME_UNCONFIRMED' });
    assert.equal(requests.filter((item) => item.method === 'POST').length, 2);
  });
});
