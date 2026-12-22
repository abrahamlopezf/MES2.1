'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const scrap = require('./run12-13-scrap.v1.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const instanceId = '12345678-1234-4234-8234-123456789abc';
const target = { ...TARGET_IDENTITY, instanceId };

test('synthetic net output excludes spool tare and reconciles the complete input', () => {
  for (const spec of Object.values(scrap.CONTRACT)) {
    assert.equal(spec.goodKg, Number((spec.pieces * (1 - 0.1)).toFixed(3)));
    assert.equal(spec.inputKg, Number((spec.goodKg + spec.scrapKg + spec.remainingKg).toFixed(3)));
  }
});
const chain = { version: 3, chainVersion: 3, fileSha256: 'a'.repeat(64), document: {
  status: 'SEALED', target, extensionEvidence: { guards: { before: 60, after: 60 }, scenarios: {
    run07: { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: 'TEST_ONLY:SEALED', executionKey: 'key', extruderId: 2,
      source: { formulaId: 31, ptiProductId: 32 }, target: { formulaId: 33, ptiProductId: 34 } },
  } },
} };

function binding(runId) {
  return scrap.sealBinding({ runId, status: 'SEALED', testOnly: true, marker: 'TEST_ONLY',
    provenance: 'TEST_ONLY_SYNTHETIC', target, chainFileSha256: chain.fileSha256, executionKey: 'key',
    namespace: `TEST_ONLY:SEALED-${runId}-PREP`, shiftSessionId: 3,
    shiftCode: 'TURNO_1', supervisorUserId: 4, extruderId: 2, formulaId: runId === 'RUN-12' ? 31 : 33, ptiProductId: runId === 'RUN-12' ? 32 : 34,
    preparationId: 5, queueId: 6, containerTraceableId: 7, mixtureQr: `MIX-${runId}`,
    initialKg: 250, remainingKg: runId === 'RUN-12' ? 250 : 70,
    approval: { actorUserId: 4, approverUserId: 9, approvalId: 'approval-1' },
    ...(runId === 'RUN-12' ? { rackId: 8, rackIds: [8], rackQrCodes: ['RACK-QR-TEST'], productionEntryIds: [] }
      : { rackIds: [8, 9], rackQrCodes: ['RACK-QR-A', 'RACK-QR-B'], productionEntryIds: [21] }),
  });
}

function snapshot(b, after) {
  const spec = scrap.CONTRACT[b.runId];
  const hasProduction = after || b.runId === 'RUN-13';
  const good = hasProduction ? spec.goodKg : 0;
  const waste = after ? spec.scrapKg : 0;
  const remaining = 250 - good - waste;
  const entry = { id: 21, rack_id: 8, queue_id: 6, process_preparation_id: 5, mixture_qr: b.mixtureQr,
    pieces: spec.pieces, net_weight_kg: spec.goodKg };
  const log = { id: 22, from_mixture_qr_id: b.mixtureQr, category: 'OPERATIVA', reason: 'DESPERDICIO_OPERATIVO',
    actual_weight_method: 'PESAJE_DIRECTO', actual_weight_kg: spec.scrapKg, estimated_weight_kg: null };
  const detail = { ...log, logged_by: 4, weighed_by: 4, weighed_at: '2026-12-15T12:00:00Z',
    mixture_consumption_applied: true, notes: b.namespace };
  return { shift: { id: 3, status: 'ABIERTO', supervisor_id: 4, shift_code: 'TURNO_1', is_expired: false },
    groups: [{ machine: { id: 2 }, active: { id: 6, status: 'ACTIVA', consumption_order_qr_id: b.mixtureQr,
      shift_session_id: 3, process_preparation_id: 5, formula_id: b.formulaId, output_pti_product_id: b.ptiProductId, container_remaining_quantity_kg: remaining } }],
    container: { containers: [{ qr_code: b.mixtureQr, queue_id: 6 }] },
    balance: { mixture_qr: b.mixtureQr, preparation_id: 5, batch_size_kg: 250, good_output_kg: good,
      actual_scrap_kg: waste, total_scrap_kg: waste, remaining_mixture_kg: remaining, unexplained_variance_kg: 0,
      production_entries: hasProduction ? [entry] : [], scrap_logs: after ? [log] : [], scrap_records_count: after ? 1 : 0 },
    trace: { traceable_item: { id: 7 }, genealogy: b.rackQrCodes },
    rackTrace: { traceable_item: { metadata: { pti_product_id: b.ptiProductId } }, traceability_events: [{ event_type: 'PRODUCCION_EXTRUSION',
      entity_type: 'ExtrusionProductionEntry', entity_id: '21', metadata: { mixture_qr: b.mixtureQr } }] },
    logs: after ? [detail] : [], racks: b.runId === 'RUN-12' ? [{ id: 8, qr_code: b.rackQrCodes[0], status: after ? 'LLENO' : 'VACIO',
      current_quantity: after ? spec.pieces : 0, max_capacity: spec.pieces, available_for_active_shift: true,
      current_pti_product_id: after ? 32 : null }] : [] };
}

function mockApi(b, options = {}) {
  let posts = 0;
  let requests = 0;
  const snapshots = [snapshot(b, false), snapshot(b, true)];
  if (options.changeBefore) options.changeBefore(snapshots[0]);
  if (options.changeAfter) options.changeAfter(snapshots[1]);
  let current = snapshots[0];
  return { get posts() { return posts; }, get requests() { return requests; }, async get(path) {
    requests++;
    if (path === '/api/health/test-target') return { status: 200, body: { data: { ...target, verified: true } } };
    if (path === '/api/auth/me') return { status: 200, body: { data: { id: 4, role: { code: 'SUPERVISOR_EXTRUSION' },
      area: { code: 'EXTRUSION' }, permissions: ['qr.read'] } } };
    const value = path.includes('/shifts/session/active') ? current.shift : path === '/api/extrusion/queue' ? current.groups
      : path.includes('/mix/containers/') ? current.container : path.includes('/mass-balance/') ? current.balance
        : path.includes('/scrap-logs?') ? current.logs : path === '/api/extrusion/racks' ? current.racks
          : path.includes('/traceability/scan/') ? (path.endsWith(encodeURIComponent(b.mixtureQr)) ? current.trace : current.rackTrace) : undefined;
    assert.notEqual(value, undefined, path);
    if (path.includes('/traceability/scan/')) return { status: 200, body: { success: true, message: value, data: 'QR consultado correctamente.' } };
    return { status: 200, body: { success: true, data: value } };
  }, async postOnce(path, payload) {
    requests++;
    posts++;
    assert.equal(path, scrap.CONTRACT[b.runId].path);
    assert.deepEqual(payload, scrap.requestBody(b));
    current = snapshots[1];
    const log = { id: 22, source_production_entry_id: b.runId === 'RUN-12' ? 21 : null };
    const result = b.runId === 'RUN-12' ? { scrap_logged: log } : { scrap_log: log };
    return { status: options.ambiguous ? null : b.runId === 'RUN-12' ? 200 : 201, body: { success: true, data: result } };
  } };
}

for (const runId of ['RUN-12', 'RUN-13']) {
  test(`${runId} refuses to persist synthetic weights as physical scale readings`, async () => {
    const b = binding(runId);
    const api = mockApi(b);
    await assert.rejects(scrap.performScenario({ api, binding: b, chain, expectedInstanceId: instanceId, journal: async () => {} }),
      { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
    assert.equal(api.posts, 0);
    assert.equal(api.requests, 0);
  });
  test(`${runId} refuses a changed source before any POST`, async () => {
    const b = binding(runId);
    const api = mockApi(b, { changeBefore: (s) => { s.shift.supervisor_id = 99; } });
    await assert.rejects(scrap.performScenario({ api, binding: b, chain, expectedInstanceId: instanceId, journal: async () => {} }), { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
    assert.equal(api.posts, 0);
    assert.equal(api.requests, 0);
  });
  test(`${runId} preserves ambiguous outcome without retry`, async () => {
    const b = binding(runId);
    const api = mockApi(b, { ambiguous: true });
    await assert.rejects(scrap.performScenario({ api, binding: b, chain, expectedInstanceId: instanceId, journal: async () => {} }), { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
    assert.equal(api.posts, 0);
    assert.equal(api.requests, 0);
  });
  test(`${runId} rejects duplicate scrap on readback`, async () => {
    const b = binding(runId);
    const api = mockApi(b, { changeAfter: (s) => { s.logs.push({ ...s.logs[0], id: 23 }); } });
    await assert.rejects(scrap.performScenario({ api, binding: b, chain, expectedInstanceId: instanceId, journal: async () => {} }), { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
    assert.equal(api.posts, 0);
    assert.equal(api.requests, 0);
  });
}

test('a modified binding or missing guard seal is refused', () => {
  const b = binding('RUN-12');
  assert.throws(() => scrap.assertBinding({ ...b, initialKg: 251 }, chain, instanceId), { code: 'SCRAP_BINDING_INVALID' });
  assert.throws(() => scrap.assertBinding(b, { ...chain, document: { ...chain.document, status: 'DRAFT' } }, instanceId), { code: 'SCRAP_CHAIN_INVALID' });
});

test('the prepared binding is sealed only for the exact approved scenario', () => {
  const b = binding('RUN-12');
  const prepared = { ...b };
  for (const key of ['status', 'testOnly', 'marker', 'provenance', 'artifactSeal']) delete prepared[key];
  const sealed = scrap.sealPreparedBinding(prepared, chain, instanceId);
  assert.equal(scrap.assertBinding(sealed, chain, instanceId).scrapKg, 10);
  assert.throws(() => scrap.sealPreparedBinding({ ...prepared, formulaId: 999 }, chain, instanceId), { code: 'SCRAP_BINDING_FIXTURE_INVALID' });
  assert.throws(() => scrap.sealPreparedBinding({ ...prepared, approval: { ...prepared.approval, approverUserId: 4 } }, chain, instanceId),
    { code: 'SCRAP_BINDING_FIXTURE_INVALID' });
});

test('application client rejects other routes and latches even a failed POST', async () => {
  const b = binding('RUN-12');
  let calls = 0;
  const page = { url: () => scrap.UI_ORIGIN + '/extrusion/board', async evaluate() { calls++; return { status: null, transportError: 'TEST' }; } };
  const api = scrap.createSessionClient(page, b);
  await assert.rejects(api.get('/api/warehouse/inventory'), { code: 'SCRAP_HTTP_SCOPE' });
  await assert.rejects(api.postOnce(scrap.CONTRACT[b.runId].path, { ...scrap.requestBody(b), quantity: 999 }), { code: 'SCRAP_POST_LATCHED' });
  await api.postOnce(scrap.CONTRACT[b.runId].path, scrap.requestBody(b));
  await assert.rejects(api.postOnce(scrap.CONTRACT[b.runId].path, scrap.requestBody(b)), { code: 'SCRAP_POST_LATCHED' });
  assert.equal(calls, 1);
});

test('journal failure prevents the only POST', async () => {
  const b = binding('RUN-13');
  const api = mockApi(b);
  await assert.rejects(scrap.performScenario({ api, binding: b, chain, expectedInstanceId: instanceId,
    journal: async () => { throw new Error('journal unavailable'); } }), { code: 'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED' });
  assert.equal(api.posts, 0);
});
